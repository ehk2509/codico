/** Portable Node.js workspace tools used by Codico outside the VS Code extension host. */
import { AppRunner } from '../appRunner';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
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
import type { ConfinedCommand } from './sandbox';

export type CliPermission = 'read' | 'edits' | 'all';
/** `always`: asked even when that kind of action is allowed without asking (Auto mode, --yes, "a"). */
export type CliApproval = (kind: 'write' | 'command', description: string, always?: boolean) => Promise<boolean>;

/** What an edit or command approval is about, so the person can change it before it happens. */
export interface ReviewRequest {
    /** A file change: the file and its complete proposed content. */
    filepath?: string;
    proposed?: string;
    /** A command to run. */
    command?: string;
}
/**
 * The answer to an approval with room for more than yes or no: a reason given with a refusal (for the
 * model), or the person's own version of the change or command (`content`) to use instead.
 */
export interface ReviewAnswer {
    approved: boolean; reason?: string; content?: string;
    /** A person answered it (the approval card), rather than a rule or a mode that approves without asking. */
    asked?: boolean;
}
export type CliReview = (kind: 'write' | 'command', description: string, request: ReviewRequest) => Promise<ReviewAnswer>;

/** The refusal as the model reads it: what was refused, then what the person said. */
function refusal(base: string, answer: ReviewAnswer): string {
    const reason = answer.reason?.replace(/\s+/g, ' ').trim().slice(0, 2000);
    return reason ? `${base}. The user said: ${reason}` : base;
}

const SKIP_DIRS = new Set(['.git', '.codico', 'node_modules', 'out', 'dist', '.next', 'coverage', '.cache']);
const PROTECTED = new Set(['.git', '.env', '.npmrc', '.ssh', '.aws', '.gnupg', '.netrc']);
const READ_LIMIT = 16_000;
const TOOL_LIMIT = 12_000;
const FILE_LIMIT = 2 * 1024 * 1024;
/** An approval is asked about the whole change: whoever shows it says so when it shows less. */
const APPROVAL_DIFF_LINES = 200_000;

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
    let braces = 0;
    for (let i = 0; i < normalized.length; i++) {
        const char = normalized[i];
        if (char === '*' && normalized[i + 1] === '*') {
            i++;
            if (normalized[i + 1] === '/') { i++; regex += '(?:.*/)?'; }
            else { regex += '.*'; }
        } else if (char === '*') { regex += '[^/]*'; }
        else if (char === '?') { regex += '[^/]'; }
        // *.{ts,tsx}: one of the alternatives
        else if (char === '{' && normalized.indexOf('}', i) > i) { braces++; regex += '(?:'; }
        else if (char === '}' && braces > 0) { braces--; regex += ')'; }
        else if (char === ',' && braces > 0) { regex += '|'; }
        else { regex += char.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&'); }
    }
    return new RegExp(regex + '$', 'i');
}

/** A glob without a folder (`*.ts`) matches at any depth, as in .gitignore and ripgrep. */
function anyDepth(pattern: string): string {
    return pattern.replace(/\\/g, '/').includes('/') ? pattern : '**/' + pattern;
}

/** Entries the portable search visits before it stops and says so (ripgrep has no such limit). */
const WALK_LIMIT = 100_000;

/** ripgrep options shared by every search: no user config, stable order, '/' paths, the same exclusions as the walk. */
const RG_BASE = ['--no-config', '--color', 'never', '--no-messages', '--hidden', '--sort', 'path', '--path-separator', '/', '--glob-case-insensitive'];
const RG_EXCLUDES = [
    ...[...SKIP_DIRS].flatMap(name => ['--glob', `!${name}/`]),
    ...[...PROTECTED, '.env*'].flatMap(name => ['--glob', `!${name}`]),
];

/**
 * The ripgrep executable on PATH, as an absolute path. Folders inside the workspace (node_modules/.bin
 * when run through npm) and relative PATH entries are skipped: a cloned project must not be able to
 * put its own `rg` in front of the user's.
 */
export function findRipgrep(workspace: string): string | null {
    const names = process.platform === 'win32' ? ['rg.exe'] : ['rg'];
    const real = (folder: string): string | undefined => { try { return fs.realpathSync.native(folder); } catch { return undefined; } };
    const root = real(workspace) ?? path.resolve(workspace);
    for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!entry || !path.isAbsolute(entry)) { continue; }
        // Compared with links resolved, so a link to a project folder is still inside it
        const folder = real(entry);
        if (!folder) { continue; }
        const inside = path.relative(root, folder);
        if (!inside || (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside))) { continue; }
        for (const name of names) {
            const candidate = path.join(folder, name);
            try {
                if (fs.statSync(candidate).isFile()) {
                    if (process.platform !== 'win32') { fs.accessSync(candidate, fs.constants.X_OK); }
                    return candidate;
                }
            } catch { /* not here */ }
        }
    }
    return null;
}

/**
 * Runs ripgrep and hands each output line to `onLine` until it returns true, which stops it.
 * Resolves with ripgrep's exit code (0 found, 1 nothing found, 2 an error such as a pattern it cannot take).
 */
function runRipgrep(rg: string, args: string[], cwd: string, signal: AbortSignal, onLine: (line: string) => boolean): Promise<number | null> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const child = spawn(rg, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        let rest = '';
        let stopped = false;
        const stop = (): void => { if (!stopped) { stopped = true; child.kill(); } };
        const onAbort = (): void => { stop(); reject(signal.reason ?? new Error('Stopped')); };
        signal.addEventListener('abort', onAbort, { once: true });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
            if (stopped) { return; }
            const lines = (rest + chunk).split('\n');
            rest = lines.pop() ?? '';
            for (const line of lines) {
                if (onLine(line.replace(/\r$/, ''))) { stop(); resolve(0); return; }
            }
        });
        child.on('error', error => { signal.removeEventListener('abort', onAbort); if (!stopped) { reject(error); } });
        child.on('close', code => {
            signal.removeEventListener('abort', onAbort);
            if (stopped) { return; }
            if (rest && onLine(rest.replace(/\r$/, ''))) { resolve(0); return; }
            resolve(code);
        });
    });
}

/** How long a command may run, unless it is set otherwise (codico config set commandTimeout). */
export const COMMAND_TIMEOUT_SECONDS = 120;

export class NodeWorkspace {
    /** Commands that run longer than this are stopped. */
    commandTimeoutMs = COMMAND_TIMEOUT_SECONDS * 1000;
    /** How a command runs: in the sandbox or not (`attended`: a person approved it). Not set: never in one. */
    sandbox?: (attended: boolean) => Promise<ConfinedCommand>;
    /** Apps started to be checked in the browser (the app tool): they keep running until stopped or Codico ends. */
    apps: AppRunner = new AppRunner();
    /** An app answers at this origin: the browser may open it. */
    onApp?: (origin: string) => void;
    readonly cwd: string;
    readonly permissions: CliPermission;
    private readonly approve: CliApproval;
    private ignoreRules: CompiledRule[];
    /** The ripgrep executable, once looked up (null: not installed). */
    private rg?: string | null;
    private readonly search = new WorkspaceCodeSearch(async signal => {
        const files: Array<{ file: string; absolute: string }> = [];
        await this.walk(this.cwd, (file, absolute) => {
            if (!SKIP_FILE_RE.test(file)) { files.push({ file, absolute }); }
            return files.length > DEFAULT_MAX_FILES;
        }, signal, true);
        return files;
    }, name => this.resolve(name));

    private readonly review: CliReview;
    /** The text of a file left unsaved in the host's editor (by its absolute path), read instead of the disk copy. */
    unsaved?: (absolutePath: string) => string | undefined;

    /** `review`: approvals that can also take a reason or the person's own version (default: `approve`). */
    constructor(cwd: string, permissions: CliPermission = 'read', approve: CliApproval = async () => false, review?: CliReview) {
        this.cwd = fs.realpathSync(cwd);
        if (!fs.statSync(this.cwd).isDirectory()) { throw new Error('Workspace must be a directory'); }
        this.permissions = permissions;
        this.approve = approve;
        this.review = review ?? (async (kind, description) => ({ approved: await approve(kind, description) }));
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
        // Models often write the project's own absolute path: one inside the workspace is taken, and confined below as
        // any other path; one outside it is not. A Windows path on another system is no path here at all.
        const absolute = path.isAbsolute(filepath) || path.win32.isAbsolute(filepath);
        if (absolute && !path.isAbsolute(filepath)) { throw new Error('Absolute paths are not allowed'); }
        const resolved = path.resolve(this.cwd, filepath);
        const rel = path.relative(this.cwd, resolved);
        if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
            throw new Error(absolute ? 'Absolute paths outside the workspace are not allowed' : 'Path escapes the workspace');
        }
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

    /** Walks the workspace; returns true when it stopped at `limit` entries before seeing them all. */
    private async walk(folder: string, collect: (relative: string, absolute: string) => Promise<boolean> | boolean, signal: AbortSignal, indexing = false, limit = 10_000): Promise<boolean> {
        const pending = [folder];
        let visited = 0;
        let truncated = false;
        while (pending.length && visited < limit) {
            signal.throwIfAborted();
            const current = pending.pop()!;
            let entries: fs.Dirent[];
            try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
            for (const item of entries) {
                signal.throwIfAborted();
                if (visited++ >= limit) { truncated = true; break; }
                if (item.isSymbolicLink()) { continue; }
                const absolute = path.join(current, item.name);
                const relative = path.relative(this.cwd, absolute);
                if (this.ignored(relative)) { continue; }
                if (item.isDirectory()) {
                    if ((!indexing || !INDEX_SKIP.has(item.name)) && !SKIP_DIRS.has(item.name) && !PROTECTED.has(item.name.toLowerCase()) && !item.name.startsWith('.env')) { pending.push(absolute); }
                } else if (item.isFile() && !PROTECTED.has(item.name.toLowerCase()) && !item.name.startsWith('.env')) {
                    const done = collect(relative.split(path.sep).join('/'), absolute);
                    if (typeof done === 'boolean' ? done : await done) { return false; }
                }
            }
        }
        // Folders still queued, or entries left in the last one: the walk stopped at the limit
        return truncated || pending.length > 0;
    }

    /** ripgrep, when it is installed and not turned off (CODICO_NO_RIPGREP=1). */
    private ripgrep(): string | null {
        if (process.env.CODICO_NO_RIPGREP) { return null; }
        if (this.rg === undefined) { this.rg = findRipgrep(this.cwd); }
        return this.rg;
    }

    /** A path ripgrep found that the walk would also have visited: the same exclusions, the ignore files included. */
    private searchable(relative: string): boolean {
        const parts = relative.split('/');
        for (const [index, name] of parts.entries()) {
            const lower = name.toLowerCase();
            if (PROTECTED.has(lower) || lower.startsWith('.env')) { return false; }
            if (index < parts.length - 1 && SKIP_DIRS.has(name)) { return false; }
        }
        return !this.ignored(relative.split('/').join(path.sep));
    }

    /** search_files through ripgrep; undefined when it is missing or cannot take the pattern (lookarounds). */
    private async ripgrepSearch(pattern: string, isRegex: boolean, glob: string | undefined, signal: AbortSignal): Promise<string | undefined> {
        const rg = this.ripgrep();
        if (!rg) { return undefined; }
        const matcher = glob ? fileGlob(anyDepth(glob)) : null;
        const args = [...RG_BASE, '--line-number', '--with-filename', '--no-heading', '--null', '--ignore-case',
            '--max-filesize', '2M', '--max-columns', '1000', ...(isRegex ? [] : ['--fixed-strings']),
            ...(glob ? ['--glob', anyDepth(glob)] : []), ...RG_EXCLUDES, '--regexp', pattern];
        const matches: string[] = [];
        let code: number | null;
        try {
            code = await runRipgrep(rg, args, this.cwd, signal, line => {
                const nul = line.indexOf('\0');
                if (nul < 0) { return false; }
                const file = line.slice(0, nul).replace(/^\.\//, '');
                const rest = line.slice(nul + 1);
                const colon = rest.indexOf(':');
                if (colon < 0 || !this.searchable(file) || (matcher && !matcher.test(file))) { return false; }
                matches.push(`${file}:${rest.slice(0, colon)}: ${rest.slice(colon + 1).trim().slice(0, 200)}`);
                return matches.length >= 60;
            });
        } catch (error) {
            if (signal.aborted) { throw error; }
            return undefined; // could not start it: the portable search
        }
        if (code === 2 && !matches.length) { return undefined; }
        return matches.join('\n').slice(0, TOOL_LIMIT) || 'No matches';
    }

    /** find_files through ripgrep's file list; undefined when it is missing. */
    private async ripgrepFiles(base: string, glob: RegExp, signal: AbortSignal): Promise<string | undefined> {
        const rg = this.ripgrep();
        if (!rg) { return undefined; }
        const folder = path.relative(this.cwd, base).split(path.sep).join('/');
        const found: string[] = [];
        try {
            await runRipgrep(rg, [...RG_BASE, '--files', ...RG_EXCLUDES, ...(folder ? ['--', folder] : [])], this.cwd, signal, line => {
                const file = line.replace(/^\.\//, '');
                if (!file || !this.searchable(file) || !glob.test(file)) { return false; }
                found.push(file);
                return found.length >= 100;
            });
        } catch (error) {
            if (signal.aborted) { throw error; }
            return undefined;
        }
        return found.join('\n') || 'No files found';
    }

    /** `onOutput`: what a command prints, as it prints it. */
    async execute(tool: ToolCall, signal: AbortSignal, onOutput?: (text: string) => void): Promise<string> {
        if (signal.aborted) { return 'Stopped'; }
        // A command or another editor may have changed the workspace exclusions.
        this.ignoreRules = this.loadRules();
        switch (tool.type) {
            case 'read_file': {
                const absolute = this.resolve(tool.filepath);
                const stat = await fs.promises.stat(absolute);
                if (!stat.isFile()) { return 'Not a file'; }
                if (stat.size > FILE_LIMIT) { return 'File too large to read (2 MB limit)'; }
                const content = this.unsaved?.(absolute) ?? await fs.promises.readFile(absolute, { encoding: 'utf8', signal });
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
                const viaRipgrep = await this.ripgrepSearch(tool.pattern, !!tool.isRegex, tool.glob, signal);
                if (viaRipgrep !== undefined) { return viaRipgrep; }
                const glob = tool.glob ? fileGlob(anyDepth(tool.glob)) : null;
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
                const partial = await this.walk(this.cwd, relative => {
                    if (glob && !glob.test(relative)) { return false; }
                    batch.push(relative);
                    return batch.length >= 6 ? flush() : false;
                }, signal, false, WALK_LIMIT);
                if (batch.length) { await flush(); }
                const note = partial ? `\n[Searched the first ${WALK_LIMIT.toLocaleString('en-US')} files and folders only: narrow the search with glob]` : '';
                return (matches.join('\n').slice(0, TOOL_LIMIT) || 'No matches') + note;
            }
            case 'search_code': {
                return (await this.search.search(tool, signal)).slice(0, TOOL_LIMIT);
            }
            case 'lsp_symbol': {
                const query = tool.query.trim().replace(/[^a-zA-Z0-9_$]/g, '');
                if (query.length < 2) { return 'Symbol name must contain at least two characters'; }
                // Portable lexical fallback for projects without an LSP server.
                // No lookahead, so ripgrep can take it too: the name ends at a character that cannot continue it
                const pattern = '(?:function|class|interface|type|const|let|def|fn|func|struct|enum)\\s+' + query.replace(/\$/g, '\\$$') + '(?:[^\\w$]|$)';
                return this.execute({ type: 'search_files', pattern, isRegex: true }, signal);
            }
            case 'get_diagnostics': {
                if (this.permissions !== 'all') { return 'Denied: diagnostics require --allow-commands'; }
                const script = path.join(this.cwd,'node_modules','typescript','bin','tsc');
                if (!fs.existsSync(script)) { return 'Project-local TypeScript compiler not found. Use run_terminal with your project test command.'; }
                if (!await this.approve('command','Run local TypeScript diagnostics (tsc --noEmit)')) { return 'Denied: diagnostics not approved'; }
                const cmd = JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' --noEmit --pretty false';
                const run = await runTerminalProcess({command:cmd,cwd:this.cwd,timeoutMs:this.commandTimeoutMs,signal,env:buildTerminalEnvironment(),onChunk:onOutput});
                return `Exit code: ${run.exitCode}${run.timedOut ? ' (timed out)' : ''}${run.stopped ? ' (stopped)' : ''}\n${clipTerminalOutput(run.output, TOOL_LIMIT)}`;
            }
            case 'find_files': {
                const base = this.resolve(tool.dirpath ?? '.');
                const found: string[] = [];
                const glob = fileGlob(anyDepth(tool.pattern));
                const viaRipgrep = await this.ripgrepFiles(base, glob, signal);
                if (viaRipgrep !== undefined) { return viaRipgrep; }
                const partial = await this.walk(base, relative => {
                    if (glob.test(relative)) { found.push(relative); }
                    return found.length >= 100;
                }, signal, false, WALK_LIMIT);
                const note = partial ? `\n[Looked at the first ${WALK_LIMIT.toLocaleString('en-US')} files and folders only: give a folder to narrow it]` : '';
                return (found.join('\n') || 'No files found') + note;
            }
            case 'write_file': {
                if (this.permissions === 'read') { return 'Denied: file changes are disabled. Use --allow-edits.'; }
                const target = this.resolve(tool.filepath);
                let original: string | undefined;
                try { original = await readEditable(target); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
                if (Buffer.byteLength(tool.content, 'utf8') > FILE_LIMIT) { return 'Edit rejected: proposed file exceeds 2 MB limit'; }
                if (original === tool.content) { return `Unchanged ${tool.filepath}`; }
                const diff = original === undefined ? tool.content.replace(/\n$/, '').split('\n').map(line => '+' + line).join('\n')
                    : computeLineDiff(original, tool.content, APPROVAL_DIFF_LINES);
                const answer = await this.review('write', `Write ${tool.filepath}\n${diff}`, { filepath: tool.filepath, proposed: tool.content });
                if (!answer.approved) { return refusal('Denied: user did not approve file write', answer); }
                const content = this.ownVersion(answer, tool.content);
                if (Buffer.byteLength(content, 'utf8') > FILE_LIMIT) { return 'Edit rejected: proposed file exceeds 2 MB limit'; }
                signal.throwIfAborted();
                this.resolve(tool.filepath);
                const current = await readEditable(target).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === 'ENOENT') { return undefined; }
                    throw error;
                });
                if (current !== original) { return 'Edit rejected: file changed while awaiting approval'; }
                await this.replaceAtomic(target, content, signal);
                return `Wrote ${tool.filepath} (${Buffer.byteLength(content, 'utf8')} bytes)` + (content === tool.content ? '' : EDITED_NOTE);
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
                const diff = computeLineDiff(original, proposed, APPROVAL_DIFF_LINES);
                const answer = await this.review('write', `Edit ${tool.filepath}\n${diff}`, { filepath: tool.filepath, proposed });
                if (!answer.approved) { return refusal('Denied: user did not approve edit', answer); }
                const content = this.ownVersion(answer, proposed);
                if (Buffer.byteLength(content, 'utf8') > FILE_LIMIT) { return 'Edit rejected: proposed file exceeds 2 MB limit'; }
                signal.throwIfAborted();
                this.resolve(tool.filepath);
                const latest = await readEditable(target);
                if (latest !== original) { return 'Edit rejected: file changed while awaiting approval'; }
                await this.replaceAtomic(target, content, signal);
                // The person's own version: what the model proposed is not what the file holds.
                if (content !== proposed) { return `Edited ${tool.filepath}` + EDITED_NOTE; }
                const line = original.slice(0, offset).split('\n').length;
                const snippet = editResultSnippet(proposed.split(/\r?\n/), line - 1, replacement.split('\n').length, 3);
                const audit = buildLocalInvariantAudit(proposed, replacement, tool.filepath, original);
                return `Edited ${tool.filepath} at line ${line}\n${snippet.text}${audit.slice(0, 2000)}`;
            }
            case 'run_terminal': {
                if (this.permissions !== 'all') { return 'Denied: commands are disabled. Use --allow-commands.'; }
                const answer = await this.review('command', `Run command: ${tool.command}`, { command: tool.command });
                if (!answer.approved) { return refusal('Denied: user did not approve command', answer); }
                // The person may have changed the command before it ran: run theirs, and say so.
                const command = answer.content?.trim() || tool.command;
                const changed = command !== tool.command ? `[The user changed the command before running it. It ran: ${command}]\n` : '';
                const box = await this.sandbox?.(answer.asked === true);
                if (box?.refusal) { return box.refusal; }
                const result = await runTerminalProcess({
                    command,
                    cwd: this.cwd,
                    timeoutMs: this.commandTimeoutMs,
                    onChunk: onOutput,
                    signal,
                    env: buildTerminalEnvironment(),
                    maxCapturedBytes: 64 * 1024,
                    sandbox: box?.wrap,
                });
                const output = `${clipTerminalOutput(result.output, TOOL_LIMIT)}${result.error ? '\n' + result.error : ''}`;
                return `Exit code: ${result.exitCode}${result.timedOut ? ' (timed out)' : ''}${result.stopped ? ' (stopped)' : ''}${box?.confined ? ' (sandboxed)' : ''}\n${changed}${output}${box?.explain(result.output, result.exitCode) ?? ''}`;
            }
            case 'app': {
                if (tool.action === 'logs') { return `[app logs]\n${this.apps.logs()}`; }
                if (tool.action === 'stop') { const n = this.apps.stop(); return `[app stop] ${n ? `Stopped ${n} app${n === 1 ? '' : 's'}.` : 'No app was running.'}`; }
                if (this.permissions !== 'all') { return 'Denied: starting an app runs a command; commands are disabled. Use --allow-commands.'; }
                const asked = tool.command ?? '';
                const answer = await this.review('command', `Run command: ${asked}`, { command: asked });
                if (!answer.approved) { return refusal('Denied: user did not approve starting the app', answer); }
                const command = answer.content?.trim() || asked;
                const box = await this.sandbox?.(answer.asked === true);
                if (box?.refusal) { return box.refusal; }
                const started = await this.apps.start({ command, url: tool.url ?? '', cwd: this.cwd, timeoutMs: Math.min(tool.timeoutSeconds ?? 90, 300) * 1000, signal, wrap: box?.wrap, ends: 'when Codico ends' });
                if (started.origin) { this.onApp?.(started.origin); }
                return `[app start: ${command}] ${started.text}${box?.confined ? '\n(It runs in the sandbox.)' : ''}`;
            }
            default: return `Tool '${tool.type}' is not supported in the standalone CLI yet`;
        }
    }

    /**
     * Several files changed at once (a rename across files): one approval for all of them, with their diffs,
     * then each is written. Gives what the model reads.
     */
    async writeAll(summary: string, files: Map<string, string>, signal: AbortSignal): Promise<string> {
        if (this.permissions === 'read') { return 'Denied: file changes are disabled. Use --allow-edits.'; }
        const originals = new Map<string, string>();
        const changes: string[] = [];
        for (const [file, after] of files) {
            const before = await readEditable(this.resolve(file));
            if (Buffer.byteLength(after, 'utf8') > FILE_LIMIT) { return `Edit rejected: ${file} would exceed the 2 MB limit`; }
            originals.set(file, before);
            changes.push(`${file}\n${computeLineDiff(before, after, APPROVAL_DIFF_LINES)}`);
        }
        const answer = await this.review('write', `${summary}\n${changes.join('\n')}`, {});
        if (!answer.approved) { return refusal('Denied: user did not approve the change', answer); }
        signal.throwIfAborted();
        // All or none: a file that changed while the person looked stops the whole change.
        for (const [file, before] of originals) {
            if (await readEditable(this.resolve(file)) !== before) { return `Edit rejected: ${file} changed while awaiting approval`; }
        }
        for (const [file, after] of files) { await this.replaceAtomic(this.resolve(file), after, signal); }
        return `${summary}: ${[...files.keys()].join(', ')}`;
    }

    /** The content to write: the person's own version when they changed the proposal while approving it. */
    private ownVersion(answer: ReviewAnswer, proposed: string): string {
        return typeof answer.content === 'string' ? answer.content : proposed;
    }
}

/** Told to the model when the person changed a proposed file before approving it. */
const EDITED_NOTE = '\n[The user edited your proposed change before approving it: the file holds their version, not yours. Read it before changing it again.]';
