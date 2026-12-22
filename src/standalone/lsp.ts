/**
 * Language servers for the CLI: the ones editors use (typescript-language-server, pyright, gopls,
 * rust-analyzer, clangd…), started when a file of their language is worked on, if one is installed. They
 * give the agent where a symbol is defined and used, its type, a file's outline, a rename across files, and
 * the errors a change brings. A server is a program that reads the project (and can run code of it, such as
 * TypeScript plugins), so starting one is asked like a command.
 */
import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { killWindowsTree } from '../terminalProcess';

export interface ServerSpec {
    id: string;
    /** The language, as the person reads it. */
    name: string;
    extensions: string[];
    command: string;
    args: string[];
    /** Whether the program found can serve the project: some need a library beside them, or a version. */
    usable?: (program: string, root: string) => boolean;
    /** What `usable` looks for, in a few words, for doctor. */
    needs?: string;
}

/** The program's real file and the folders above it, nearest first. */
function above(program: string): string[] {
    let folder: string;
    try { folder = path.dirname(fs.realpathSync(program)); } catch { return []; }
    const folders = [folder];
    for (let parent = path.dirname(folder); parent !== folder; folder = parent, parent = path.dirname(parent)) { folders.push(parent); }
    return folders;
}

/**
 * typescript-language-server runs the tsserver of TypeScript 6 or older: the project's own, or one installed
 * beside the server. TypeScript 7 has none (it serves editors itself: tsc --lsp).
 */
function tsserverFor(program: string, root: string): boolean {
    const tsserver = (folder: string): boolean => fs.existsSync(path.join(folder, 'node_modules', 'typescript', 'lib', 'tsserver.js'));
    return tsserver(root) || above(program).some(tsserver);
}

/** tsc of TypeScript 7 or newer, which serves editors with --lsp. */
function nativeTsc(program: string): boolean {
    const folders = above(program);
    // npm on Windows: tsc.cmd beside node_modules/typescript
    const packages = [...folders.slice(0, 3).map(folder => path.join(folder, 'package.json')), ...(folders[0] ? [path.join(folders[0], 'node_modules', 'typescript', 'package.json')] : [])];
    for (const file of packages) {
        try {
            const found = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string };
            if (found.name === 'typescript') { return Number(found.version?.split('.')[0]) >= 7; }
        } catch { /* not this one */ }
    }
    return false;
}

const SCRIPT_FILES = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** In order of preference within a language: the first one installed that can serve the project is used. */
export const SERVERS: ServerSpec[] = [
    { id: 'typescript', name: 'TypeScript', extensions: SCRIPT_FILES, command: 'typescript-language-server', args: ['--stdio'], usable: tsserverFor, needs: 'TypeScript 6 or older, in the project or installed beside it' },
    { id: 'vtsls', name: 'TypeScript', extensions: SCRIPT_FILES, command: 'vtsls', args: ['--stdio'] },
    { id: 'tsc', name: 'TypeScript', extensions: SCRIPT_FILES, command: 'tsc', args: ['--lsp', '--stdio'], usable: program => nativeTsc(program), needs: 'TypeScript 7 or newer' },
    { id: 'tsgo', name: 'TypeScript', extensions: SCRIPT_FILES, command: 'tsgo', args: ['--lsp', '--stdio'] },
    { id: 'pyright', name: 'Python', extensions: ['.py', '.pyi'], command: 'pyright-langserver', args: ['--stdio'] },
    { id: 'basedpyright', name: 'Python', extensions: ['.py', '.pyi'], command: 'basedpyright-langserver', args: ['--stdio'] },
    { id: 'pylsp', name: 'Python', extensions: ['.py', '.pyi'], command: 'pylsp', args: [] },
    { id: 'gopls', name: 'Go', extensions: ['.go'], command: 'gopls', args: [] },
    { id: 'rust-analyzer', name: 'Rust', extensions: ['.rs'], command: 'rust-analyzer', args: [] },
    { id: 'clangd', name: 'C and C++', extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh'], command: 'clangd', args: [] },
];

/** How to install a server of each language, as doctor says it. */
export const INSTALL: Record<string, string> = {
    'TypeScript': 'npm install -g typescript (TypeScript 7 serves editors itself) or npm install -g @vtsls/language-server',
    'Python': 'npm install -g pyright',
    'Go': 'go install golang.org/x/tools/gopls@latest',
    'Rust': 'rustup component add rust-analyzer',
    'C and C++': 'install clangd (Debian and Ubuntu: sudo apt install clangd; macOS: brew install llvm)',
};

/** Files at the top of a project that show it uses a language. */
const MARKERS: Record<string, string[]> = {
    'TypeScript': ['tsconfig.json', 'jsconfig.json', 'package.json'],
    'Python': ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile'],
    'Go': ['go.mod'],
    'Rust': ['Cargo.toml'],
    'C and C++': ['compile_commands.json', 'CMakeLists.txt', 'meson.build'],
};

export interface ServerProgram {
    /** The language. */
    name: string;
    /** The programs that serve it, in order of preference. */
    commands: string[];
    /** The one that will be used, if any, and where. */
    command?: string;
    program?: string;
    /** Installed, but cannot serve this project: what each needs. */
    unusable: { command: string; needs: string }[];
    /** The project shows that it uses the language. */
    used: boolean;
    install: string;
}

/** The servers of a language that can serve the project, in order of preference. */
function candidates(name: string, root: string, env: NodeJS.ProcessEnv): { spec: ServerSpec; program: string }[] {
    return SERVERS.filter(spec => spec.name === name).flatMap(spec => {
        const program = findProgram(spec.command, root, env);
        return program && (!spec.usable || spec.usable(program, root)) ? [{ spec, program }] : [];
    });
}

/** Each language: its servers, the one used, and whether the project uses it (for doctor and /status). */
export function serverPrograms(root: string, env: NodeJS.ProcessEnv = process.env): ServerProgram[] {
    const names = [...new Set(SERVERS.map(spec => spec.name))];
    return names.map(name => {
        const specs = SERVERS.filter(spec => spec.name === name);
        const found = candidates(name, root, env)[0];
        const unusable = specs.filter(spec => spec.usable && spec !== found?.spec && !candidates(name, root, env).some(item => item.spec === spec))
            .flatMap(spec => { const program = findProgram(spec.command, root, env); return program ? [{ command: spec.command, needs: spec.needs ?? '' }] : []; });
        return {
            name, commands: specs.map(spec => spec.command), command: found?.spec.command, program: found?.program, unusable,
            used: (MARKERS[name] ?? []).some(marker => fs.existsSync(path.join(root, marker))), install: INSTALL[name] ?? '',
        };
    });
}

const LANGUAGE_IDS: Record<string, string> = {
    '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.jsx': 'javascriptreact', '.py': 'python', '.pyi': 'python', '.go': 'go', '.rs': 'rust', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp',
};

/**
 * The program on PATH, as an absolute path. Folders of the project are skipped (node_modules/.bin when run
 * through npm, and relative entries): a cloned repository must not choose the program that runs.
 */
export function findProgram(name: string, project: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
    const real = (folder: string): string | undefined => { try { return fs.realpathSync.native(folder); } catch { return undefined; } };
    const root = real(project) ?? path.resolve(project);
    const names = platform === 'win32' ? [`${name}.cmd`, `${name}.exe`, name] : [name];
    for (const entry of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
        if (!entry || !path.isAbsolute(entry)) { continue; }
        const folder = real(entry);
        if (!folder) { continue; }
        const inside = path.relative(root, folder);
        if (!inside || (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside))) { continue; }
        for (const candidate of names) {
            const file = path.join(folder, candidate);
            try {
                if (!fs.statSync(file).isFile()) { continue; }
                if (platform !== 'win32') { fs.accessSync(file, fs.constants.X_OK); }
                return file;
            } catch { /* not this one */ }
        }
    }
    return undefined;
}

interface Position { line: number; character: number }
interface Range { start: Position; end: Position }
interface Location { uri: string; range: Range }
export interface Diagnostic { range: Range; severity?: number; code?: string | number; source?: string; message: string }
interface TextEdit { range: Range; newText: string }
interface WorkspaceEdit { changes?: Record<string, TextEdit[]>; documentChanges?: Array<{ textDocument: { uri: string }; edits: TextEdit[] } | { kind: string }> }
interface DocumentSymbol { name: string; kind: number; range: Range; selectionRange?: Range; location?: Location; children?: DocumentSymbol[]; containerName?: string }

const SYMBOL_KINDS = ['', 'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string',
    'number', 'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator', 'type parameter'];
const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

/** Starts a server: the program and its arguments, in the project folder. */
export type Launch = (program: string, args: string[], cwd: string) => ChildProcess;
export const plainLaunch: Launch = (program, args, cwd) => {
    // npm's programs on Windows are .cmd files, which run through cmd.exe: their path is quoted for it.
    const shell = process.platform === 'win32' && /\.cmd$/i.test(program);
    return spawn(shell ? `"${program}"` : program, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, shell });
};

/** Ends a server; on Windows with what it started (a .cmd server runs under cmd.exe, which alone would end). */
function end(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) { return; }
    if (process.platform === 'win32' && child.pid) { killWindowsTree(child.pid, true); } else { child.kill(); }
}

/** A server started through the operating system's sandbox (sandbox.ts): `wrap` turns a shell command into the confined one. */
export function confinedLaunch(wrap: (shell: string, command: string) => { file: string; args: string[] }): Launch {
    const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;
    return (program, args, cwd) => {
        const confined = wrap('/bin/sh', `exec ${[program, ...args].map(quote).join(' ')}`);
        return spawn(confined.file, confined.args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    };
}

/**
 * The host's word on starting a server, asked once for each language: how it starts (in the sandbox or
 * not), or why it does not.
 */
export type Permit = (spec: ServerSpec, program: string) => Promise<Launch | string>;

/** JSON-RPC over the server's standard input and output (Content-Length framing). */
class Connection {
    private next = 1;
    private buffer = Buffer.alloc(0);
    private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
    private ended: Error | undefined;

    constructor(private readonly child: ChildProcess, private readonly onNotice: (method: string, params: unknown) => void, private readonly onRequest: (method: string, params: unknown) => unknown) {
        child.stdout!.on('data', (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.read(); });
        const end = (why: string): void => {
            this.ended ??= new Error(why);
            for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(this.ended); }
            this.pending.clear();
        };
        child.on('exit', code => end(`the language server stopped (exit code ${code})`));
        child.on('error', error => end(`the language server could not start: ${error.message}`));
        child.stdin!.on('error', () => undefined);
    }

    get alive(): boolean { return !this.ended; }

    private read(): void {
        for (;;) {
            const head = this.buffer.indexOf('\r\n\r\n');
            if (head < 0) { return; }
            const length = Number(/Content-Length:\s*(\d+)/i.exec(this.buffer.subarray(0, head).toString('ascii'))?.[1]);
            if (!Number.isFinite(length)) { this.buffer = this.buffer.subarray(head + 4); continue; }
            if (this.buffer.length < head + 4 + length) { return; }
            const body = this.buffer.subarray(head + 4, head + 4 + length).toString('utf8');
            this.buffer = this.buffer.subarray(head + 4 + length);
            let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
            try { message = JSON.parse(body); } catch { continue; }
            if (message.method && message.id !== undefined) {
                let result: unknown = null;
                try { result = this.onRequest(message.method, message.params); } catch { /* answered with null */ }
                this.send({ jsonrpc: '2.0', id: message.id, result: result ?? null });
            } else if (message.method) {
                this.onNotice(message.method, message.params);
            } else if (typeof message.id === 'number') {
                const waiting = this.pending.get(message.id);
                if (!waiting) { continue; }
                this.pending.delete(message.id);
                clearTimeout(waiting.timer);
                if (message.error) { waiting.reject(new Error(message.error.message)); } else { waiting.resolve(message.result); }
            }
        }
    }

    private send(message: object): void {
        if (this.ended) { return; }
        const body = Buffer.from(JSON.stringify(message), 'utf8');
        this.child.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
        this.child.stdin!.write(body);
    }

    request<T>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
        if (this.ended) { return Promise.reject(this.ended); }
        const id = this.next++;
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`the language server did not answer ${method} in ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
            this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
            this.send({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method: string, params: unknown): void { this.send({ jsonrpc: '2.0', method, params }); }
}

/** One running server, for the files of its language in one project. */
export class LanguageServer {
    private readonly open = new Map<string, { version: number; text: string }>();
    private readonly diagnostics = new Map<string, { at: number; version?: number; list: Diagnostic[] }>();
    /** Called on each file's diagnostics (`uri`), while problems() waits. */
    private readonly waiting = new Set<(uri: string) => void>();
    /** The server gives a file's diagnostics when asked (textDocument/diagnostic, as TypeScript 7 does) instead of sending them. */
    private pull = false;
    private constructor(readonly spec: ServerSpec, readonly program: string, private readonly root: string, private readonly connection: Connection, private readonly child: ChildProcess) { }

    static async start(spec: ServerSpec, program: string, root: string, launch: Launch = plainLaunch): Promise<LanguageServer> {
        const child = launch(program, spec.args, root);
        let server: LanguageServer | undefined;
        const folder = [{ uri: pathToFileURL(root).href, name: path.basename(root) }];
        const connection = new Connection(child, (method, params) => server?.notice(method, params), (method, params) => {
            // One answer for each setting asked: none set.
            if (method === 'workspace/configuration') { return ((params as { items?: unknown[] } | undefined)?.items ?? []).map(() => null); }
            if (method === 'workspace/workspaceFolders') { return folder; }
            return null;
        });
        server = new LanguageServer(spec, program, root, connection, child);
        try {
            const answer = await connection.request<{ capabilities?: { diagnosticProvider?: unknown } }>('initialize', {
                // No process id: a server in the sandbox cannot see this process and would stop at once. It ends when its input closes.
                processId: null, rootUri: folder[0].uri, rootPath: root, workspaceFolders: folder, clientInfo: { name: 'codico' },
                capabilities: {
                    textDocument: {
                        synchronization: { didSave: true, dynamicRegistration: false }, publishDiagnostics: { relatedInformation: false },
                        hover: { contentFormat: ['plaintext', 'markdown'] }, definition: { linkSupport: false }, references: {},
                        documentSymbol: { hierarchicalDocumentSymbolSupport: true }, rename: { prepareSupport: false },
                        diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
                    },
                    workspace: { workspaceFolders: true, configuration: true, applyEdit: false },
                    window: { workDoneProgress: false },
                },
            }, 30_000);
            server.pull = !!answer?.capabilities?.diagnosticProvider;
            connection.notify('initialized', {});
            return server;
        } catch (error) { end(child); throw error; }
    }

    get alive(): boolean { return this.connection.alive; }

    private notice(method: string, params: unknown): void {
        if (method !== 'textDocument/publishDiagnostics') { return; }
        const { uri, version, diagnostics } = params as { uri: string; version?: number; diagnostics: Diagnostic[] };
        this.diagnostics.set(uri, { at: Date.now(), version: typeof version === 'number' ? version : undefined, list: diagnostics ?? [] });
        for (const look of [...this.waiting]) { look(uri); }
    }

    private uri(file: string): string { return pathToFileURL(path.resolve(this.root, file)).href; }

    /** The server sees the file as it is on the disk now. `changed`: it had not seen this text; `opened`: nor the file. */
    private sync(file: string): { uri: string; changed: boolean; opened: boolean } {
        const uri = this.uri(file);
        const text = fs.readFileSync(path.resolve(this.root, file), 'utf8');
        const known = this.open.get(uri);
        if (!known) {
            this.open.set(uri, { version: 1, text });
            this.connection.notify('textDocument/didOpen', { textDocument: { uri, languageId: LANGUAGE_IDS[path.extname(file).toLowerCase()] ?? 'plaintext', version: 1, text } });
            return { uri, changed: true, opened: true };
        }
        if (known.text === text) { return { uri, changed: false, opened: false }; }
        known.version++;
        known.text = text;
        this.connection.notify('textDocument/didChange', { textDocument: { uri, version: known.version }, contentChanges: [{ text }] });
        this.connection.notify('textDocument/didSave', { textDocument: { uri } });
        return { uri, changed: true, opened: false };
    }

    /**
     * The errors and warnings of a file as it is now: the server's next word on it. Undefined when it gives
     * none in `waitMs` (a server that is still reading the project), so that nothing old passes for new.
     */
    async problems(file: string, waitMs = 4000): Promise<Diagnostic[] | undefined> {
        if (this.pull) { return this.ask(this.sync(file).uri, waitMs); }
        const asked = Date.now();
        const { uri, changed, opened } = this.sync(file);
        if (this.spec.id === 'typescript') { return this.tsserver(uri, waitMs); }
        const version = this.open.get(uri)!.version;
        const earlier = this.diagnostics.get(uri);
        const fresh = (): boolean => {
            const known = this.diagnostics.get(uri);
            return !!known && (known.version === undefined || known.version >= version) && (!changed || known.at >= asked);
        };
        if (fresh()) { return this.diagnostics.get(uri)!.list; }
        // Servers send a file's diagnostics again only when they change: of a file they spoke of before, no word
        // for a while (half a second after their last word on any file) means the same as before.
        const unchanged = !opened && earlier !== undefined;
        const answered = await new Promise<boolean>(resolve => {
            let quiet: NodeJS.Timeout | undefined;
            const finish = (value: boolean): void => { clearTimeout(timer); clearTimeout(quiet); this.waiting.delete(look); resolve(value); };
            const timer = setTimeout(() => finish(false), waitMs);
            const hush = (): void => { clearTimeout(quiet); quiet = setTimeout(() => finish(false), Math.max(500, asked + 1500 - Date.now())); };
            const look = (): void => { if (fresh()) { finish(true); } else if (unchanged) { hush(); } };
            if (unchanged) { hush(); }
            this.waiting.add(look);
        });
        return answered ? this.diagnostics.get(uri)!.list : unchanged ? earlier.list : undefined;
    }

    /**
     * typescript-language-server: TypeScript's own diagnostics of the file, asked at once (the server sends
     * none for a file whose diagnostics did not change).
     */
    private async tsserver(uri: string, waitMs: number): Promise<Diagnostic[] | undefined> {
        interface TsDiagnostic { start: { line: number; offset: number }; end: { line: number; offset: number }; text: string; code?: number; category?: string }
        const run = (command: string): Promise<TsDiagnostic[]> => this.connection.request<{ body?: TsDiagnostic[] } | null>('workspace/executeCommand',
            { command: 'typescript.tsserverRequest', arguments: [command, { file: uri }] }, waitMs).then(answer => Array.isArray(answer?.body) ? answer.body : []);
        try {
            const found = (await Promise.all([run('syntacticDiagnosticsSync'), run('semanticDiagnosticsSync')])).flat();
            const list: Diagnostic[] = found.map(item => ({
                range: { start: { line: item.start.line - 1, character: item.start.offset - 1 }, end: { line: item.end.line - 1, character: item.end.offset - 1 } },
                severity: item.category === 'warning' ? 2 : item.category === 'suggestion' ? 4 : item.category === 'message' ? 3 : 1,
                code: item.code, source: 'ts', message: item.text,
            }));
            this.diagnostics.set(uri, { at: Date.now(), list });
            return list;
        } catch { return undefined; }
    }

    /** A file's diagnostics, asked of a server that gives them when asked. */
    private async ask(uri: string, waitMs: number): Promise<Diagnostic[] | undefined> {
        const report = await this.connection.request<{ kind?: string; items?: Diagnostic[] } | null>('textDocument/diagnostic', { textDocument: { uri } }, waitMs).catch(() => undefined);
        if (report?.kind !== 'full') { return undefined; }
        this.diagnostics.set(uri, { at: Date.now(), list: report.items ?? [] });
        return report.items ?? [];
    }

    /**
     * Errors in other files than this one that the server reported since `since` (a change can break the code
     * that uses it). Of a server that gives diagnostics when asked, those of the other open files are asked.
     */
    async errorsElsewhere(file: string, since: number): Promise<Map<string, Diagnostic[]>> {
        const own = this.uri(file);
        if (this.pull) {
            const others = [...this.open.keys()].filter(uri => uri !== own).slice(0, 20);
            await Promise.all(others.map(uri => this.ask(uri, 4000)));
        }
        const found = new Map<string, Diagnostic[]>();
        for (const [uri, known] of this.diagnostics) {
            const errors = known.list.filter(item => (item.severity ?? 1) === 1);
            if (uri === own || known.at < since || !errors.length) { continue; }
            let name: string;
            try { name = path.relative(this.root, fileURLToPath(uri)); } catch { continue; }
            if (name.startsWith('..') || path.isAbsolute(name)) { continue; }
            found.set(name.split(path.sep).join('/'), errors);
        }
        return found;
    }

    /** Where the symbol on this line (1-based) is: a position the server takes. */
    private position(file: string, line: number | undefined, symbol: string): Position {
        const lines = fs.readFileSync(path.resolve(this.root, file), 'utf8').split(/\r?\n/);
        // "Config.load" or "Parser::parse": the server is asked about the last part.
        const name = symbol.split(/::|->|[.#]/).filter(Boolean).pop() ?? symbol;
        const word = new RegExp(`(^|[^\\w$])(${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![\\w$])`);
        const order = line ? [line - 1, ...lines.keys()].filter(index => index >= 0 && index < lines.length) : [...lines.keys()];
        for (const index of order) {
            const found = word.exec(lines[index]);
            // An index into the line in UTF-16 units, as the protocol counts.
            if (found) { return { line: index, character: found.index + found[1].length }; }
        }
        throw new Error(`"${symbol}" is not in ${file}${line ? ` (looked on line ${line} first)` : ''}`);
    }

    private where(location: Location): string {
        let file: string;
        try { file = fileURLToPath(location.uri); } catch { return location.uri; }
        const relative = path.relative(this.root, file);
        const shown = !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : file;
        let text = '';
        try { text = fs.readFileSync(file, 'utf8').split(/\r?\n/)[location.range.start.line]?.trim() ?? ''; } catch { /* not readable */ }
        return `${shown}:${location.range.start.line + 1}: ${text.slice(0, 160)}`;
    }

    async definition(file: string, line: number | undefined, symbol: string): Promise<string[]> {
        const { uri } = this.sync(file);
        const found = await this.connection.request<Location | Location[] | null>('textDocument/definition', { textDocument: { uri }, position: this.position(file, line, symbol) });
        return (Array.isArray(found) ? found : found ? [found] : []).map(location => this.where('targetUri' in location ? { uri: (location as unknown as { targetUri: string }).targetUri, range: (location as unknown as { targetRange: Range }).targetRange } : location));
    }

    async references(file: string, line: number | undefined, symbol: string): Promise<string[]> {
        const { uri } = this.sync(file);
        const found = await this.connection.request<Location[] | null>('textDocument/references', { textDocument: { uri }, position: this.position(file, line, symbol), context: { includeDeclaration: true } });
        return (found ?? []).map(location => this.where(location));
    }

    async hover(file: string, line: number | undefined, symbol: string): Promise<string> {
        const { uri } = this.sync(file);
        const found = await this.connection.request<{ contents: unknown } | null>('textDocument/hover', { textDocument: { uri }, position: this.position(file, line, symbol) });
        const text = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value) ? value.map(text).join('\n') : value && typeof value === 'object' && 'value' in value ? String((value as { value: unknown }).value) : '';
        return text(found?.contents).replace(/```\w*\n?/g, '').trim();
    }

    async symbols(file: string): Promise<string[]> {
        const { uri } = this.sync(file);
        const found = await this.connection.request<DocumentSymbol[] | null>('textDocument/documentSymbol', { textDocument: { uri } });
        const lines: string[] = [];
        const walk = (items: DocumentSymbol[], depth: number): void => {
            for (const item of items) {
                const at = (item.selectionRange ?? item.range ?? item.location?.range)?.start.line ?? 0;
                lines.push(`${'  '.repeat(depth)}${SYMBOL_KINDS[item.kind] ?? 'symbol'} ${item.name} (line ${at + 1})`);
                if (item.children?.length) { walk(item.children, depth + 1); }
            }
        };
        walk(found ?? [], 0);
        return lines;
    }

    /** The files a rename changes, with their new text; nothing is written. */
    async rename(file: string, line: number | undefined, symbol: string, newName: string): Promise<Map<string, { before: string; after: string }>> {
        const { uri } = this.sync(file);
        const edit = await this.connection.request<WorkspaceEdit | null>('textDocument/rename', { textDocument: { uri }, position: this.position(file, line, symbol), newName });
        const byFile = new Map<string, TextEdit[]>();
        for (const [target, edits] of Object.entries(edit?.changes ?? {})) { byFile.set(target, edits); }
        for (const change of edit?.documentChanges ?? []) {
            if ('kind' in change) { throw new Error(`the rename also creates, renames or deletes files (${change.kind}): do it by hand`); }
            byFile.set(change.textDocument.uri, [...(byFile.get(change.textDocument.uri) ?? []), ...change.edits]);
        }
        const files = new Map<string, { before: string; after: string }>();
        for (const [target, edits] of byFile) {
            const absolute = fileURLToPath(target);
            const relative = path.relative(this.root, absolute);
            if (relative.startsWith('..') || path.isAbsolute(relative)) { throw new Error(`the rename reaches outside the project (${absolute})`); }
            const before = fs.readFileSync(absolute, 'utf8');
            files.set(relative.split(path.sep).join('/'), { before, after: applyEdits(before, edits) });
        }
        return files;
    }

    /** Diagnostics as lines: "src/a.ts:12:5 error TS2322: …", "app.py:4:14 error reportAssignmentType: …". */
    static describe(file: string, list: Diagnostic[], most = 20): string[] {
        const code = (item: Diagnostic): string => item.code === undefined || item.code === '' ? ''
            : typeof item.code === 'number' && /^(?:typescript|ts)$/i.test(item.source ?? '') ? ` TS${item.code}` : ` ${item.code}`;
        return [...list].sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1) || a.range.start.line - b.range.start.line).slice(0, most)
            .map(item => `${file}:${item.range.start.line + 1}:${item.range.start.character + 1} ${SEVERITY[item.severity ?? 1] ?? 'error'}${code(item)}: ${item.message.replace(/\s+/g, ' ').trim()}`);
    }

    stop(): void {
        if (!this.connection.alive) { return; }
        void this.connection.request('shutdown', null, 2000).then(() => this.connection.notify('exit', null), () => undefined).finally(() => setTimeout(() => end(this.child), 500).unref());
    }

    /** At once, as Codico exits. */
    kill(): void { end(this.child); }
}

/** Text edits applied to a text, the last first so that the earlier positions stay right. */
export function applyEdits(text: string, edits: TextEdit[]): string {
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) { if (text[i] === '\n') { lineStarts.push(i + 1); } }
    const offset = (position: Position): number => Math.min(text.length, (lineStarts[position.line] ?? text.length) + position.character);
    let result = text;
    for (const edit of [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start))) {
        result = result.slice(0, offset(edit.range.start)) + edit.newText + result.slice(offset(edit.range.end));
    }
    return result;
}

export interface ServerState extends ServerProgram {
    /** idle: not needed yet; unavailable: not installed, not approved or did not start (why). */
    state: 'idle' | 'starting' | 'running' | 'stopped' | 'unavailable';
    why?: string;
}

/**
 * The language servers of a project: found when a file of their language is worked on, started once
 * `permit` says so (asked once a session for each), and stopped when Codico ends.
 */
export class LanguageServers {
    private readonly running = new Map<string, Promise<LanguageServer | string>>();
    /** What each language's start came to: its server, or why there is none. */
    private readonly settled = new Map<string, LanguageServer | string>();
    private readonly children = new Set<ChildProcess>();

    private installed: string[] | undefined;

    constructor(readonly root: string, private readonly permit: Permit, private readonly env: NodeJS.ProcessEnv = process.env) { }

    /** The languages with a server installed, looked up once (the agent's tools stay the same all session). */
    languages(): string[] {
        this.installed ??= serverPrograms(this.root, this.env).filter(item => item.program).map(item => item.name);
        return this.installed;
    }

    /** The server for a file, starting it if it may start; or why there is none. */
    for(file: string): Promise<LanguageServer | string> {
        const extension = path.extname(file).toLowerCase();
        const specs = SERVERS.filter(spec => spec.extensions.includes(extension));
        if (!specs.length) { return Promise.resolve(`no language server is known for ${extension || 'this kind of'} files`); }
        const key = specs[0].name;
        const known = this.running.get(key);
        if (known) {
            return known.then(server => typeof server === 'string' || server.alive ? server : (this.running.delete(key), this.for(file)));
        }
        const started = (async (): Promise<LanguageServer | string> => {
            const failed: string[] = [];
            // The host is asked once for the language (it may ask the person); a server that does not start gives way to the next.
            for (const { spec, program } of candidates(key, this.root, this.env)) {
                const launch = await this.permit(spec, program);
                if (typeof launch === 'string') { return launch; }
                const tracked: Launch = (file, args, cwd) => {
                    const child = launch(file, args, cwd);
                    this.children.add(child);
                    child.on('exit', () => this.children.delete(child));
                    return child;
                };
                try { return await LanguageServer.start(spec, program, this.root, tracked); }
                catch (error) { failed.push(`${spec.command} did not start: ${(error as Error).message.slice(0, 300)}`); }
            }
            if (failed.length) { return `the ${key} language server could not start (${failed.join('; ')})`; }
            const unusable = serverPrograms(this.root, this.env).find(item => item.name === key)?.unusable ?? [];
            return unusable.length ? `no ${key} language server can serve this project: ${unusable.map(item => `${item.command} needs ${item.needs}`).join('; ')}`
                : `no ${key} language server is installed (${specs.map(spec => spec.command).join(', ')})`;
        })();
        this.running.set(key, started);
        void started.then(server => this.settled.set(key, server));
        return started;
    }

    /** A server that is already running for this file's language, without starting one or asking. */
    async ready(file: string): Promise<LanguageServer | undefined> {
        const extension = path.extname(file).toLowerCase();
        const spec = SERVERS.find(item => item.extensions.includes(extension));
        const known = spec ? await this.running.get(spec.name) : undefined;
        return known && typeof known !== 'string' && known.alive ? known : undefined;
    }

    /** Each language: the server installed for it, and whether it runs (or why not), for /status. */
    status(): ServerState[] {
        return serverPrograms(this.root, this.env).map(item => {
            const settled = this.settled.get(item.name);
            const state: ServerState['state'] = settled === undefined ? (this.running.has(item.name) ? 'starting' : 'idle') : typeof settled === 'string' ? 'unavailable' : settled.alive ? 'running' : 'stopped';
            return { ...item, state, ...(typeof settled === 'string' ? { why: settled } : {}) };
        });
    }

    async stopAll(): Promise<void> {
        for (const started of this.running.values()) { const server = await started; if (typeof server !== 'string') { server.stop(); } }
        this.running.clear();
        this.settled.clear();
    }

    /** At once, as Codico exits: every server, also one still starting. Resolves when they have ended (at most 3 s). */
    killAll(): Promise<void> {
        const ending = [...this.children].filter(child => child.exitCode === null && child.signalCode === null).map(child => new Promise<void>(resolve => {
            child.once('exit', () => resolve());
            end(child);
        }));
        return Promise.race([Promise.all(ending).then(() => undefined), new Promise<void>(resolve => setTimeout(resolve, 3000).unref())]);
    }
}
