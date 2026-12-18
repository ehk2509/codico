/** Portable Node.js workspace tools used by Codico outside the VS Code extension host. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { buildTerminalEnvironment, clipTerminalOutput, runTerminalProcess } from '../terminalProcess';
import type { ToolCall } from '../toolParser';
import { buildLocalInvariantAudit } from '../localInvariantAudit';
import { extractSymbols } from '../codeSearch';
import { editResultSnippet, numberLines, sliceFileByLines, withoutLineNumbers } from '../fileReadWindow';
import { DEFAULT_MAX_FILES, SKIP_DIRS as INDEX_SKIP, SKIP_FILE_RE } from '../searchPolicy';
import { WorkspaceCodeSearch } from './codeSearch';
import { computeLineDiff } from '../lineDiff';
import { CompiledRule, compileIgnoreRules, ignoredByRules } from '../ignorePattern';

export type CliPermission = 'read' | 'edits' | 'all';
export type CliApproval = (kind: 'write' | 'command', description: string) => Promise<boolean>;

const SKIP_DIRS = new Set(['.git', '.codico', 'node_modules', 'out', 'dist', '.next', 'coverage', '.cache']);
const PROTECTED = new Set(['.git', '.env', '.npmrc', '.ssh', '.aws', '.gnupg', '.netrc']);
const READ_LIMIT = 16_000;
const TOOL_LIMIT = 12_000;
const FILE_LIMIT = 2 * 1024 * 1024;

async function readEditable(target: string): Promise<string> {
    const bytes = await fs.promises.readFile(target);
    if (!isUtf8(bytes) || bytes.includes(0)) {
        throw new Error('Edit rejected: expected a UTF-8 text file');
    }
    return bytes.toString('utf8');
}

function fileGlob(pattern: string): RegExp {
    // Cross-platform: glob syntax always uses '/', even on Windows.
    const normalized = pattern.replace(/\\/g, '/');
    let regex = '^';
    for (let i = 0; i < normalized.length; i++) {
        const char = normalized[i];
        if (char === '*' && normalized[i + 1] === '*') {
            i++;
            if (normalized[i + 1] === '/') { i++; regex += '(?:.*/)?'; }
            else { regex += '.*'; }
        } else if (char === '*') { regex += '[^/]*'; }
        else if (char === '?') { regex += '[^/]'; }
        else { regex += char.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&'); }
    }
    return new RegExp(regex + '$', 'i');
}

export class NodeWorkspace {
    readonly cwd: string;
    readonly permissions: CliPermission;
    private readonly approve: CliApproval;
    private ignoreRules: CompiledRule[];
    private readonly search = new WorkspaceCodeSearch(async signal => {
        const files: Array<{ file: string; absolute: string }> = [];
        await this.walk(this.cwd, (file, absolute) => {
            if (!SKIP_FILE_RE.test(file)) { files.push({ file, absolute }); }
            return files.length > DEFAULT_MAX_FILES;
        }, signal, true);
        return files;
    }, name => this.resolve(name));

    constructor(cwd: string, permissions: CliPermission = 'read', approve: CliApproval = async () => false) {
        this.cwd = fs.realpathSync(cwd);
        if (!fs.statSync(this.cwd).isDirectory()) { throw new Error('Workspace must be a directory'); }
        this.permissions = permissions;
        this.approve = approve;
        this.ignoreRules = this.loadRules();
    }

    private loadRules(): CompiledRule[] {
        const load = (name: string): CompiledRule[] => {
            const filename = path.join(this.cwd, name);
            try {
                if (!fs.lstatSync(filename).isFile()) { throw new Error(name + ' must be a regular file'); }
                return compileIgnoreRules(fs.readFileSync(filename, 'utf8'));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
                throw error;
            }
        };
        return [...load('.copilotignore'), ...load('.codicoignore')];
    }

    private ignored(relative: string): boolean {
        if (!this.ignoreRules.length) { return false; }
        const parts = relative.split(path.sep).filter(Boolean);
        for (let i = 1; i <= parts.length; i++) {
            if (ignoredByRules(this.ignoreRules, parts.slice(0, i).join('/'))) { return true; }
        }
        return false;
    }

    /**
     * Publish a complete file in a single rename, rather than truncating the destination.
     * Renaming replaces a final symlink instead of following it, protecting against a
     * symlink introduced after approval. Preserve POSIX executable mode on replacements.
     */
    private async replaceAtomic(target: string, content: string, signal: AbortSignal): Promise<void> {
        const relative = path.relative(this.cwd, target);
        this.resolve(relative);
        const parent = path.dirname(target);
        await fs.promises.mkdir(parent, { recursive: true });
        this.resolve(relative);
        const temp = path.join(parent, `.codico-write-${randomUUID()}.tmp`);
        try {
            const previous = await fs.promises.stat(target).catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') { return undefined; }
                throw error;
            });
            await fs.promises.writeFile(temp, content, {
                encoding: 'utf8', flag: 'wx', mode: previous?.mode ?? 0o666,
            });
            if (previous && process.platform !== 'win32') {
                await fs.promises.chmod(temp, previous.mode);
            }
            this.resolve(relative);
            signal.throwIfAborted();
            await fs.promises.rename(temp, target);
        } finally {
            await fs.promises.rm(temp, { force: true }).catch(() => {});
        }
    }

    /** Reject escapes and symlink traversal, including a symlink inside an otherwise allowed path. */
    resolve(filepath: string): string {
        if (!filepath || typeof filepath !== 'string' || filepath.includes('\0')) { throw new Error('Invalid workspace path'); }
        if (path.isAbsolute(filepath) || path.win32.isAbsolute(filepath)) { throw new Error('Absolute paths are not allowed'); }
        const resolved = path.resolve(this.cwd, filepath);
        const rel = path.relative(this.cwd, resolved);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) { throw new Error('Path escapes the workspace'); }
        const segments = rel.split(path.sep).filter(Boolean);
        if (segments.some(segment => PROTECTED.has(segment.toLowerCase()) || /^\.env\./i.test(segment))) { throw new Error('Protected path'); }
        if (this.ignored(rel)) { throw new Error('Ignored workspace path'); }
        let current = this.cwd;
        for (const segment of segments) {
            current = path.join(current, segment);
            try {
                if (fs.lstatSync(current).isSymbolicLink()) { throw new Error('Symlink paths are not allowed'); }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') { break; }
                throw err;
            }
        }
        return resolved;
    }

    private async walk(folder: string, collect: (relative: string, absolute: string) => Promise<boolean> | boolean, signal: AbortSignal, indexing = false): Promise<void> {
        const pending = [folder];
        let visited = 0;
        while (pending.length && visited < 10_000) {
            signal.throwIfAborted();
            const current = pending.pop()!;
            let entries: fs.Dirent[];
            try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
            for (const item of entries) {
                signal.throwIfAborted();
                if (visited++ >= 10_000) { break; }
                if (item.isSymbolicLink()) { continue; }
                const absolute = path.join(current, item.name);
                const relative = path.relative(this.cwd, absolute);
                if (this.ignored(relative)) { continue; }
                if (item.isDirectory()) {
                    if ((!indexing || !INDEX_SKIP.has(item.name)) && !SKIP_DIRS.has(item.name) && !PROTECTED.has(item.name.toLowerCase()) && !item.name.startsWith('.env')) { pending.push(absolute); }
                } else if (item.isFile() && !PROTECTED.has(item.name.toLowerCase()) && !item.name.startsWith('.env')) {
                    const done = collect(relative.split(path.sep).join('/'), absolute);
                    if (typeof done === 'boolean' ? done : await done) { return; }
                }
            }
        }
    }

    async execute(tool: ToolCall, signal: AbortSignal): Promise<string> {
        if (signal.aborted) { return 'Stopped'; }
        // A command or another editor may have changed the workspace exclusions.
        this.ignoreRules = this.loadRules();
        switch (tool.type) {
            case 'read_file': {
                const absolute = this.resolve(tool.filepath);
                const stat = await fs.promises.stat(absolute);
                if (!stat.isFile()) { return 'Not a file'; }
                if (stat.size > FILE_LIMIT) { return 'File too large to read (2 MB limit)'; }
                const content = await fs.promises.readFile(absolute, { encoding: 'utf8', signal });
                if (content.includes('\0')) { return 'Binary file: use a text file'; }
                const large = tool.startLine == null && tool.endLine == null && content.split('\n', 301).length > 300;
                const view = sliceFileByLines(content.replace(/\r\n/g, '\n'), tool.startLine, tool.endLine, large ? 60 : 160);
                const numbered = numberLines(view.text, view.startLine);
                const visible = numbered.slice(0, READ_LIMIT);
                const end = view.startLine + visible.split('\n').length - 1;
                const clipped = visible.length < numbered.length ? ', some characters are left out' : '';
                const header = `[read_file: ${tool.filepath} lines ${view.startLine}–${end} of ${view.totalLines}${clipped}]`;
                const outline = large ? extractSymbols(content.split('\n'), path.extname(absolute))
                    .slice(0, 60).map(symbol => `${symbol.line + 1} ${symbol.name}`).join(', ').slice(0, 1500) : '';
                return header + '\n' + visible + (outline ? '\n[Outline, use start_line and end_line for details] ' + outline : '');
            }
            case 'list_directory': {
                const absolute = this.resolve(tool.dirpath || '.');
                const names = await fs.promises.readdir(absolute, { withFileTypes: true });
                return names.filter(e => !SKIP_DIRS.has(e.name) && !PROTECTED.has(e.name.toLowerCase()) && !e.name.startsWith('.env') && !e.isSymbolicLink() && !this.ignored(path.relative(this.cwd, path.join(absolute, e.name))))
                    .slice(0, 200).map(e => `${e.isDirectory() ? 'dir ' : 'file'} ${e.name}`).join('\n');
            }
            case 'search_files': {
                const literal = tool.pattern.toLowerCase();
                const regex = tool.isRegex ? new RegExp(tool.pattern, 'i') : null;
                const glob = tool.glob ? fileGlob(tool.glob) : null;
                const matches: string[] = [];
                // Process small batches in parallel. Merge in directory order
                // and stop at the result cap, without reading the whole repo.
                const batch: string[] = [];
                const flush = async (): Promise<boolean> => {
                    const files = batch.splice(0);
                    const contents = await Promise.all(files.map(async file => {
                        try {
                            const absolute = this.resolve(file);
                            if ((await fs.promises.stat(absolute)).size > FILE_LIMIT) { return; }
                            return await fs.promises.readFile(absolute, { encoding: 'utf8', signal });
                        } catch { return; } // a concurrent deletion should not cancel other matches
                    }));
                    signal.throwIfAborted();
                    for (const [i, text] of contents.entries()) {
                        if (!text || text.includes('\0') || (!regex && !text.toLowerCase().includes(literal))) { continue; }
                        for (const [lineNo, line] of text.split(/\r?\n/).entries()) {
                            if (regex ? regex.test(line.slice(0, 1000)) : line.toLowerCase().includes(literal)) {
                                matches.push(`${files[i]}:${lineNo + 1}: ${line.trim().slice(0, 200)}`);
                                if (matches.length >= 60) { return true; }
                            }
                        }
                    }
                    return false;
                };
                await this.walk(this.cwd, relative => {
                    if (glob && !glob.test(relative)) { return false; }
                    batch.push(relative);
                    return batch.length >= 6 ? flush() : false;
                }, signal);
                if (batch.length) { await flush(); }
                return matches.join('\n').slice(0, TOOL_LIMIT) || 'No matches';
            }
            case 'search_code': {
                return (await this.search.search(tool, signal)).slice(0, TOOL_LIMIT);
            }
            case 'lsp_symbol': {
                const query = tool.query.trim().replace(/[^a-zA-Z0-9_$]/g, '');
                if (query.length < 2) { return 'Symbol name must contain at least two characters'; }
                // Portable lexical fallback for projects without an LSP server.
                const pattern = '(?:function|class|interface|type|const|let|def|fn|func|struct|enum)\\s+' + query.replace(/\$/g, '\\$$') + '(?![\\w$])';
                return this.execute({ type: 'search_files', pattern, isRegex: true }, signal);
            }
            case 'get_diagnostics': {
                if (this.permissions !== 'all') { return 'Denied: diagnostics require --allow-commands'; }
                const script = path.join(this.cwd,'node_modules','typescript','bin','tsc');
                if (!fs.existsSync(script)) { return 'Project-local TypeScript compiler not found. Use run_terminal with your project test command.'; }
                if (!await this.approve('command','Run local TypeScript diagnostics (tsc --noEmit)')) { return 'Denied: diagnostics not approved'; }
                const cmd = JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' --noEmit --pretty false';
                const run = await runTerminalProcess({command:cmd,cwd:this.cwd,timeoutMs:120_000,signal,env:buildTerminalEnvironment()});
                return `Exit code: ${run.exitCode}${run.timedOut ? ' (timed out)' : ''}${run.stopped ? ' (stopped)' : ''}\n${clipTerminalOutput(run.output, TOOL_LIMIT)}`;
            }
            case 'find_files': {
                const base = this.resolve(tool.dirpath ?? '.');
                const found: string[] = [];
                const glob = fileGlob(tool.pattern.includes('/') ? tool.pattern : '**/' + tool.pattern);
                await this.walk(base, relative => {
                    if (glob.test(relative)) { found.push(relative); }
                    return found.length >= 100;
                }, signal);
                return found.join('\n') || 'No files found';
            }
            case 'write_file': {
                if (this.permissions === 'read') { return 'Denied: file changes are disabled. Use --allow-edits.'; }
                const target = this.resolve(tool.filepath);
                let original: string | undefined;
                try { original = await readEditable(target); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
                if (Buffer.byteLength(tool.content, 'utf8') > FILE_LIMIT) { return 'Edit rejected: proposed file exceeds 2 MB limit'; }
                if (original === tool.content) { return `Unchanged ${tool.filepath}`; }
                const diff = computeLineDiff(original ?? '', tool.content, 80);
                if (!await this.approve('write', `Write ${tool.filepath}\n${diff}`)) { return 'Denied: user did not approve file write'; }
                signal.throwIfAborted();
                this.resolve(tool.filepath);
                const current = await readEditable(target).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') { return undefined; }
                    throw error;
                });
                if (current !== original) { return 'Edit rejected: file changed while awaiting approval'; }
                await this.replaceAtomic(target, tool.content, signal);
                return `Wrote ${tool.filepath} (${Buffer.byteLength(tool.content, 'utf8')} bytes)`;
            }
            case 'edit_file': {
                if (this.permissions === 'read') { return 'Denied: edits are disabled. Use --allow-edits.'; }
                const target = this.resolve(tool.filepath);
                const original = await readEditable(target);
                // A model often copies LF text from the numbered view of a CRLF file.
                // Keep literal matching and reject even overlapping duplicate matches.
                const windows = original.includes('\r\n') && !/(^|[^\r])\n/.test(original);
                const eol = (text: string) => windows ? text.replace(/\r?\n/g, '\r\n') : text;
                let oldText = eol(tool.oldStr), replacement = eol(tool.newStr);
                if (!original.includes(oldText)) {
                    const bare = withoutLineNumbers(tool.oldStr);
                    if (bare !== null) {
                        oldText = eol(bare);
                        replacement = eol(withoutLineNumbers(tool.newStr) ?? tool.newStr);
                    }
                }
                const offset = original.indexOf(oldText);
                if (!oldText || offset < 0 || offset !== original.lastIndexOf(oldText)) {
                    return 'Edit rejected: old_str must match exactly once. ' + (offset < 0
                        ? 'Read the current lines and match their exact indentation.'
                        : 'Include unique neighboring lines in old_str and new_str.');
                }
                const proposed = original.slice(0, offset) + replacement + original.slice(offset + oldText.length);
                if (proposed === original) { return `Unchanged ${tool.filepath}`; }
                if (Buffer.byteLength(proposed, 'utf8') > FILE_LIMIT) { return 'Edit rejected: proposed file exceeds 2 MB limit'; }
                const diff = computeLineDiff(original, proposed, 80);
                if (!await this.approve('write', `Edit ${tool.filepath}\n${diff}`)) { return 'Denied: user did not approve edit'; }
                signal.throwIfAborted();
                this.resolve(tool.filepath);
                const latest = await readEditable(target);
                if (latest !== original) { return 'Edit rejected: file changed while awaiting approval'; }
                await this.replaceAtomic(target, proposed, signal);
                const line = original.slice(0, offset).split('\n').length;
                const snippet = editResultSnippet(proposed.split(/\r?\n/), line - 1, replacement.split('\n').length, 3);
                const audit = buildLocalInvariantAudit(proposed, replacement, tool.filepath, original);
                return `Edited ${tool.filepath} at line ${line}\n${snippet.text}${audit.slice(0, 2000)}`;
            }
            case 'run_terminal': {
                if (this.permissions !== 'all') { return 'Denied: commands are disabled. Use --allow-commands.'; }
                if (!await this.approve('command', `Run command: ${tool.command}`)) { return 'Denied: user did not approve command'; }
                const result = await runTerminalProcess({
                    command: tool.command,
                    cwd: this.cwd,
                    timeoutMs: 120_000,
                    signal,
                    env: buildTerminalEnvironment(),
                    maxCapturedBytes: 64 * 1024,
                });
                return `Exit code: ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}${result.stopped ? ' (stopped)' : ''}\n${clipTerminalOutput(result.output, TOOL_LIMIT)}${result.error ? '\n' + result.error : ''}`;
            }
            default: return `Tool '${tool.type}' is not supported in the standalone CLI yet`;
        }
    }
}
