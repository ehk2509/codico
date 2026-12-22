import { createHash } from 'crypto';
import { parseTeamFence, TeamTool } from './teamTools';
import { DebugTool, parseDebugFence } from './debugTools';
import { parseVerifyFence, VerifyTool } from './verifyTools';

export interface WriteFileTool {
    type: 'write_file';
    filepath: string;
    content: string;
}

export interface ReadFileTool {
    type: 'read_file';
    filepath: string;
    startLine?: number;
    endLine?: number;
}

export interface ListDirectoryTool {
    type: 'list_directory';
    dirpath: string;
}

export interface RunTerminalTool {
    type: 'run_terminal';
    command: string;
    /** Acceptance criteria the command shows (AC1…): a passing run records them as met on its result. */
    verifies?: string[];
}

/** Criterion ids named in a list ("AC1, AC2", "ac3 AC4"). */
export function criterionIds(text: string | undefined): string[] {
    return [...new Set((text ?? '').split(/[\s,;]+/).filter(id => /^AC\d+$/i.test(id)).map(id => id.toUpperCase()))];
}

export interface SearchFilesTool {
    type: 'search_files';
    pattern: string;
    glob?: string;
    isRegex: boolean;
}

export interface EditFileTool {
    type: 'edit_file';
    filepath: string;
    oldStr: string;
    newStr: string;
}

export interface GetDiagnosticsTool {
    type: 'get_diagnostics';
    filepath?: string;
}

export interface FetchUrlTool {
    type: 'fetch_url';
    url: string;
}

export interface WebSearchTool {
    type: 'web_search';
    query: string;
}

export interface RememberTool {
    type: 'remember';
    /** One short fact to keep for later sessions. Empty with `replaces`: remove that note. */
    note?: string;
    topic?: string;
    /** Words of an existing note to replace or remove. */
    replaces?: string;
}

/** The CLI: how a dialog the step opens is answered (prompt, alert, confirm): text for a prompt, true to accept, false to dismiss. */
export type DialogAnswer = string | boolean;

export interface BrowserNavigateTool {
    type: 'browser_navigate';
    url: string;
    dialog?: DialogAnswer;
}

export interface BrowserClickTool {
    type: 'browser_click';
    selector: string;
    dialog?: DialogAnswer;
}

export interface BrowserTypeTool {
    type: 'browser_type';
    selector: string;
    text: string;
    submit?: boolean;
    dialog?: DialogAnswer;
}

export interface BrowserGetTextTool {
    type: 'browser_get_text';
    selector?: string;
}

export interface BrowserScreenshotTool {
    type: 'browser_screenshot';
    /** The CLI: compare the page with this saved look (a name), saving it the first time. */
    baseline?: string;
    /** Take the page as it is now as the new baseline. */
    update?: boolean;
    /** Only this element. */
    selector?: string;
}

export interface BrowserCloseTool {
    type: 'browser_close';
}

export interface FindFilesTool {
    type: 'find_files';
    pattern: string;   // glob or filename fragment
    dirpath?: string;  // root dir, defaults to workspace root
}

export interface McpCallTool {
    type: 'mcp_call';
    server: string;
    tool: string;
    args: Record<string, unknown>;
}

export interface LspSymbolTool {
    type: 'lsp_symbol';
    /** Symbol name or prefix to search for across the workspace. */
    query: string;
}

/**
 * The CLI's desktop control (--allow-desktop): other applications' windows, read and acted on through the
 * system's accessibility interface. `element`: a path from `read`, or a name.
 */
export interface DesktopTool {
    type: 'desktop';
    action: 'windows' | 'read' | 'click' | 'type' | 'focus' | 'toggle' | 'open';
    window?: string;
    element?: string;
    text?: string;
    command?: string;
}

/** A question to the language server of a file's language (the standalone CLI). Lines count from 1. */
export interface LspTool {
    type: 'lsp';
    action: 'definition' | 'references' | 'hover' | 'symbols' | 'diagnostics' | 'rename';
    file: string;
    line?: number;
    symbol?: string;
    newName?: string;
}

export interface DebugGetVariablesTool {
    type: 'debug_get_variables';
    /** Optional frame index (0 = top of call stack). Defaults to 0. */
    frameId?: number;
}

export interface DebugGetCallstackTool {
    type: 'debug_get_callstack';
}

export interface DebugListBreakpointsTool {
    type: 'debug_list_breakpoints';
}

export interface UpdateTodoTool {
    type: 'update_todo';
    items: Array<{ status: 'pending' | 'active' | 'done' | 'failed'; text: string }>;
}

/** Ranked search of the whole repository for a description or identifiers. */
export interface SearchCodeTool {
    type: 'search_code';
    query: string;
    /** Only files under this folder. */
    path?: string;
    maxResults?: number;
}

/** Hands a look-around task to a subagent with its own conversation; only its report comes back. */
export interface DelegateTool {
    type: 'delegate';
    task: string;
    /** A project agent (.codico/agents) whose instructions the subagent follows. */
    agent?: string;
}

export type ToolCall =
    | TeamTool
    | DebugTool
    | VerifyTool
    | RememberTool
    | WebSearchTool
    | WriteFileTool
    | ReadFileTool
    | ListDirectoryTool
    | RunTerminalTool
    | SearchFilesTool
    | FindFilesTool
    | EditFileTool
    | GetDiagnosticsTool
    | FetchUrlTool
    | BrowserNavigateTool
    | BrowserClickTool
    | BrowserTypeTool
    | BrowserGetTextTool
    | BrowserScreenshotTool
    | BrowserCloseTool
    | McpCallTool
    | LspSymbolTool
    | LspTool
    | DesktopTool
    | DebugGetVariablesTool
    | DebugGetCallstackTool
    | DebugListBreakpointsTool
    | UpdateTodoTool
    | DelegateTool
    | SearchCodeTool;

/**
 * Identity of a tool call for loop detection: the tool type plus a hash of all
 * of its arguments. Two calls only share a fingerprint when they are truly
 * identical (e.g. the same file written with the same content).
 *
 * An acceptance claim is identified by what it claims (the criterion, the result and the evidence it
 * cites), not by its explanation: a model that is refused and tries again with the same claim worded
 * a little differently is repeating itself, and must not look like new work each time.
 */
export function toolFingerprint(tool: ToolCall): string {
    const identity = tool.type === 'acceptance'
        ? { type: tool.type, action: tool.action, criterion: tool.criterion, result: tool.result, evidence: tool.evidence ? [...tool.evidence].sort() : undefined, criteria: tool.criteria }
        : tool;
    const hash = createHash('sha1').update(JSON.stringify(identity)).digest('hex');
    return `${tool.type}:${hash}`;
}

const TOOL_NAMES = 'write_file|read_file|list_directory|run_terminal|search_files|find_files|edit_file|get_diagnostics|fetch_url|web_search|remember|browser_navigate|browser_click|browser_type|browser_get_text|browser_screenshot|browser_close|mcp_call|lsp_symbol|lsp|desktop|debug_get_variables|debug_get_callstack|debug_list_breakpoints|update_todo|delegate|search_code|team|app|browser_expect|acceptance|debug';
const TOOL_FENCE_OPEN_RE = new RegExp('(`{3,})(' + TOOL_NAMES + ')[ \\t]*\\r?\\n', 'g');
const FENCE_LINE_RE = /^ {0,3}(`{3,})(.*)$/;

export interface ToolFence {
    type: string;
    /** Index of the opening backticks. */
    start: number;
    /** Index just past the closing backticks. */
    end: number;
    body: string;
}

export interface ToolFenceScan {
    fences: ToolFence[];
    /** Start of a tool fence that has not been closed yet, or -1. */
    unclosedStart: number;
    unclosedType?: string;
    /** Body received so far for the unclosed fence. */
    unclosedBody?: string;
}

/**
 * Finds tool fences in model output. Unlike a plain regex this understands code
 * blocks nested in the fence body (e.g. a README written with write_file): a
 * fence line with an info string ("```bash") opens a nested block and the next
 * bare fence line closes it, so only the matching bare line closes the tool fence.
 * Fences opened with N backticks (e.g. ````write_file) only close on a bare line
 * of at least N backticks, so shorter fences inside are plain content.
 *
 * A closing line is only accepted once its newline has arrived (the stream may
 * still extend it to "```bash"), unless `final` is set because the stream ended.
 */
export function scanToolFences(text: string, from = 0, final = false): ToolFenceScan {
    const fences: ToolFence[] = [];
    let pos = from;
    for (;;) {
        TOOL_FENCE_OPEN_RE.lastIndex = pos;
        const open = TOOL_FENCE_OPEN_RE.exec(text);
        if (!open) { return { fences, unclosedStart: -1 }; }

        const fenceLen = open[1].length;
        const bodyStart = open.index + open[0].length;
        let depth = 0;
        let lineStart = bodyStart;
        let closed: ToolFence | null = null;
        while (lineStart <= text.length) {
            const nl = text.indexOf('\n', lineStart);
            const terminated = nl !== -1;
            const lineEnd = terminated ? nl : text.length;
            const fm = FENCE_LINE_RE.exec(text.slice(lineStart, lineEnd).replace(/\r$/, ''));
            if (fm && fm[1].length >= fenceLen) {
                if (fm[2].trim() !== '') {
                    depth++;
                } else if (depth > 0) {
                    depth--;
                } else if (terminated || final) {
                    const bodyEnd = Math.max(bodyStart, lineStart - 1);
                    closed = {
                        type: open[2],
                        start: open.index,
                        end: lineStart + fm[0].indexOf('`') + fm[1].length,
                        body: text.slice(bodyStart, bodyEnd).replace(/\r$/, ''),
                    };
                    break;
                }
            }
            if (!terminated) { break; }
            lineStart = nl + 1;
        }

        if (!closed) {
            return { fences, unclosedStart: open.index, unclosedType: open[2], unclosedBody: text.slice(bodyStart) };
        }
        fences.push(closed);
        pos = closed.end;
    }
}

/**
 * Index of a tool fence opened at or after `from` that is never closed, or -1.
 * Happens when a model ends its response without writing the closing ```.
 */
export function findUnclosedToolFence(text: string, from = 0): number {
    return scanToolFences(text, from, true).unclosedStart;
}

/**
 * Parses all tool call fenced blocks from the model's raw output.
 */
export function parseToolCalls(rawContent: string): ToolCall[] {
    const tools: ToolCall[] = [];
    for (const fence of scanToolFences(rawContent, 0, true).fences) {
        tools.push(...parseToolBody(fence.type, fence.body));
    }
    return tools;
}

/** Parses the body of a single tool fence (the text between its opening and closing lines). */
export function parseToolBody(toolType: string, body: string): ToolCall[] {
    const tools: ToolCall[] = [];
    switch (toolType) {
        case 'write_file': {
            const tool = parseWriteFileBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'read_file': {
            const fp = extractField(body, 'filepath');
            if (fp) {
                const startRaw = extractField(body, 'start_line');
                const endRaw = extractField(body, 'end_line');
                const startLine = startRaw ? parseInt(startRaw, 10) : undefined;
                const endLine = endRaw ? parseInt(endRaw, 10) : undefined;
                const tool: ReadFileTool = {
                    type: 'read_file',
                    filepath: fp,
                };
                if (startLine && startLine > 0) { tool.startLine = startLine; }
                if (endLine && endLine > 0) { tool.endLine = endLine; }
                tools.push(tool);
            }
            break;
        }
        case 'list_directory': {
            const dp = extractField(body, 'dirpath') ?? '.';
            tools.push({ type: 'list_directory', dirpath: dp });
            break;
        }
        case 'run_terminal': {
            const cmd = extractMultilineField(body, 'command');
            const verifies = criterionIds(extractField(body, 'verifies'));
            if (cmd) { tools.push({ type: 'run_terminal', command: cmd, ...(verifies.length ? { verifies } : {}) }); }
            break;
        }
        case 'search_files': {
            const pattern = extractField(body, 'pattern');
            if (pattern) {
                const glob = extractField(body, 'glob');
                const regexRaw = extractField(body, 'regex');
                const isRegex = regexRaw === 'true';
                tools.push({ type: 'search_files', pattern, glob, isRegex });
            }
            break;
        }
        case 'find_files': {
            const pattern = extractField(body, 'pattern');
            if (pattern) {
                const dirpath = extractField(body, 'dirpath');
                tools.push({ type: 'find_files', pattern, dirpath });
            }
            break;
        }
        case 'edit_file': {
            const tool = parseEditFileBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'get_diagnostics': {
            const fp = extractField(body, 'filepath');
            tools.push({ type: 'get_diagnostics', filepath: fp });
            break;
        }
        case 'fetch_url': {
            const url = extractField(body, 'url');
            if (url) { tools.push({ type: 'fetch_url', url }); }
            break;
        }
        case 'web_search': {
            const query = extractField(body, 'query');
            if (query) { tools.push({ type: 'web_search', query }); }
            break;
        }
        case 'remember': {
            const note = extractField(body, 'note'); const topic = extractField(body, 'topic'); const replaces = extractField(body, 'replaces');
            if (note || replaces) { tools.push({ type: 'remember', ...(note ? { note } : {}), ...(topic ? { topic } : {}), ...(replaces ? { replaces } : {}) }); }
            break;
        }
        case 'search_code': {
            const query = extractField(body, 'query');
            if (query) {
                const pathPrefix = extractField(body, 'path');
                const max = parseInt(extractField(body, 'max_results') ?? '', 10);
                tools.push({ type: 'search_code', query, ...(pathPrefix ? { path: pathPrefix } : {}), ...(max > 0 ? { maxResults: max } : {}) });
            }
            break;
        }
        case 'app': case 'browser_expect': case 'acceptance': {
            const tool = parseVerifyFence(toolType, body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'debug': {
            const tool = parseDebugFence(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'team': {
            const tool = parseTeamFence(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'delegate': {
            // The task runs to the end of the block; "agent:" is an optional first line
            const at = body.search(/^task:/m);
            const task = at >= 0 ? body.slice(at + 'task:'.length).trim() : '';
            const agent = at > 0 ? extractField(body.slice(0, at), 'agent') : undefined;
            if (task) { tools.push({ type: 'delegate', task, ...(agent ? { agent } : {}) }); }
            break;
        }
        case 'browser_navigate': {
            const url = extractField(body, 'url');
            if (url) { tools.push({ type: 'browser_navigate', url }); }
            break;
        }
        case 'browser_click': {
            const selector = extractField(body, 'selector');
            if (selector) { tools.push({ type: 'browser_click', selector }); }
            break;
        }
        case 'browser_type': {
            const selector = extractField(body, 'selector');
            const text = extractFieldAllowEmpty(body, 'text');
            if (selector && text != null) {
                const submitRaw = extractField(body, 'submit');
                tools.push({ type: 'browser_type', selector, text, submit: submitRaw === 'true' });
            }
            break;
        }
        case 'browser_get_text': {
            const selector = extractField(body, 'selector');
            tools.push({ type: 'browser_get_text', selector });
            break;
        }
        case 'browser_screenshot': {
            const baseline = extractField(body, 'baseline');
            const selector = extractField(body, 'selector');
            tools.push({ type: 'browser_screenshot', ...(baseline && /^[\w.-]{1,60}$/.test(baseline) ? { baseline } : {}), ...(extractField(body, 'update') === 'true' ? { update: true } : {}), ...(selector ? { selector } : {}) });
            break;
        }
        case 'browser_close': {
            tools.push({ type: 'browser_close' });
            break;
        }
        case 'mcp_call': {
            const tool = parseMcpCallBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'lsp_symbol': {
            const query = extractField(body, 'query');
            if (query) { tools.push({ type: 'lsp_symbol', query }); }
            break;
        }
        case 'desktop': {
            const tool = desktopToolFromArgs({ action: extractField(body, 'action'), window: extractField(body, 'window'), element: extractField(body, 'element'), text: extractField(body, 'text'), command: extractField(body, 'command') });
            if (tool) { tools.push(tool); }
            break;
        }
        case 'lsp': {
            const tool = lspToolFromArgs({ action: extractField(body, 'action'), file: extractField(body, 'file'), line: extractField(body, 'line'), symbol: extractField(body, 'symbol'), new_name: extractField(body, 'new_name') });
            if (tool) { tools.push(tool); }
            break;
        }
        case 'debug_get_variables': {
            const frameIdRaw = extractField(body, 'frame_id');
            const frameId = frameIdRaw ? parseInt(frameIdRaw, 10) : undefined;
            tools.push({ type: 'debug_get_variables', frameId: Number.isNaN(frameId) ? undefined : frameId });
            break;
        }
        case 'debug_get_callstack': {
            tools.push({ type: 'debug_get_callstack' });
            break;
        }
        case 'debug_list_breakpoints': {
            tools.push({ type: 'debug_list_breakpoints' });
            break;
        }
        case 'update_todo': {
            const items: UpdateTodoTool['items'] = [];
            for (const line of body.split('\n')) {
                const trimmed = line.trim();
                const doneMatch = /^-\s+\[x\]\s+(.+)/i.exec(trimmed);
                const activeMatch = /^-\s+\[~\]\s+(.+)/.exec(trimmed);
                const failMatch = /^-\s+\[!\]\s+(.+)/.exec(trimmed);
                const pendingMatch = /^-\s+\[\s\]\s+(.+)/.exec(trimmed);
                if (doneMatch)    { items.push({ status: 'done',    text: doneMatch[1].trim() }); }
                else if (activeMatch) { items.push({ status: 'active', text: activeMatch[1].trim() }); }
                else if (failMatch)   { items.push({ status: 'failed', text: failMatch[1].trim() }); }
                else if (pendingMatch){ items.push({ status: 'pending',text: pendingMatch[1].trim() }); }
            }
            if (items.length > 0) { tools.push({ type: 'update_todo', items }); }
            break;
        }
    }

    return tools;
}

const DESKTOP_ACTIONS = ['windows', 'read', 'click', 'type', 'focus', 'toggle', 'open'] as const;

/** A desktop call from the model's arguments, or null when it lacks what its action needs. */
export function desktopToolFromArgs(args: Record<string, unknown>): DesktopTool | null {
    const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined;
    const action = text('action')?.toLowerCase() as DesktopTool['action'] | undefined;
    if (!action || !(DESKTOP_ACTIONS as readonly string[]).includes(action)) { return null; }
    const window = text('window');
    const element = text('element');
    const command = text('command');
    // What is typed is kept as it is, spaces too.
    const typed = typeof args.text === 'string' ? args.text : undefined;
    if (action === 'open' && !command) { return null; }
    if (action !== 'open' && action !== 'windows' && !window) { return null; }
    if (['click', 'type', 'focus', 'toggle'].includes(action) && !element) { return null; }
    if (action === 'type' && typed === undefined) { return null; }
    return { type: 'desktop', action, ...(window ? { window } : {}), ...(element ? { element } : {}), ...(typed !== undefined ? { text: typed } : {}), ...(command ? { command } : {}) };
}

const LSP_ACTIONS = ['definition', 'references', 'hover', 'symbols', 'diagnostics', 'rename'] as const;

/** The language server call from its arguments; null when it cannot be asked. */
export function lspToolFromArgs(args: Record<string, unknown>): LspTool | null {
    const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined;
    const action = text('action')?.toLowerCase() as LspTool['action'] | undefined;
    const file = text('file') ?? text('filepath');
    if (!action || !(LSP_ACTIONS as readonly string[]).includes(action) || !file) { return null; }
    const line = typeof args.line === 'number' ? args.line : Number(text('line'));
    const symbol = text('symbol');
    const newName = text('new_name') ?? text('newName');
    if (action !== 'symbols' && action !== 'diagnostics' && !symbol) { return null; }
    if (action === 'rename' && !newName) { return null; }
    return { type: 'lsp', action, file, ...(Number.isInteger(line) && line > 0 ? { line } : {}), ...(symbol ? { symbol } : {}), ...(newName ? { newName } : {}) };
}

function extractField(body: string, key: string): string | undefined {
    for (const line of body.split(/\r?\n/)) {
        if (line.startsWith(`${key}:`)) {
            const val = line.slice(key.length + 1).trim();
            return val || undefined;
        }
    }
    return undefined;
}

function extractFieldAllowEmpty(body: string, key: string): string | undefined {
    for (const line of body.split(/\r?\n/)) {
        if (line.startsWith(`${key}:`)) {
            return line.slice(key.length + 1).trim();
        }
    }
    return undefined;
}

// Matches a "fieldname: value" header line — used to stop multiline field collection.
const FIELD_HEADER_RE = /^[a-z_]+:/;

function extractMultilineField(body: string, key: string): string | undefined {
    const lines = body.split(/\r?\n/);
    let inField = false;
    const result: string[] = [];

    for (const line of lines) {
        if (!inField) {
            if (line.startsWith(`${key}:`)) {
                inField = true;
                const inline = line.slice(key.length + 1).trim();
                if (inline) { result.push(inline); }
            }
        } else {
            // Stop when we hit another field header (but not the starting key itself)
            if (FIELD_HEADER_RE.test(line) && !line.startsWith(`${key}:`)) { break; }
            result.push(line);
        }
    }

    while (result.length > 0 && result[result.length - 1].trim() === '') {
        result.pop();
    }
    return result.length > 0 ? result.join('\n') : undefined;
}

function parseWriteFileBlock(body: string): WriteFileTool | null {
    const lines = body.split(/\r?\n/);
    let filepath = '';
    const contentLines: string[] = [];
    let inContent = false;

    for (const line of lines) {
        if (!inContent) {
            if (line.startsWith('filepath:')) {
                filepath = line.slice('filepath:'.length).trim();
            } else if (line.startsWith('content:')) {
                inContent = true;
                const inline = line.slice('content:'.length).trim();
                if (inline) { contentLines.push(inline); }
            }
        } else {
            contentLines.push(line);
        }
    }

    if (!filepath || !inContent) { return null; }

    // Strip only extra trailing blank lines — preserve a single trailing newline.
    while (contentLines.length > 1 && contentLines[contentLines.length - 1].trim() === '' && contentLines[contentLines.length - 2].trim() === '') {
        contentLines.pop();
    }

    return { type: 'write_file', filepath, content: contentLines.join('\n') };
}

function parseEditFileBlock(body: string): EditFileTool | null {
    const lines = body.split(/\r?\n/);
    let filepath = '';
    const oldStrLines: string[] = [];
    const newStrLines: string[] = [];
    type State = 'header' | 'old' | 'new';
    let state: State = 'header';

    for (const line of lines) {
        if (state === 'header') {
            if (line.startsWith('filepath:')) {
                filepath = line.slice('filepath:'.length).trim();
            } else if (line.startsWith('old_str:')) {
                state = 'old';
                const inline = line.slice('old_str:'.length).trim();
                if (inline) { oldStrLines.push(inline); }
            }
        } else if (state === 'old') {
            // Only treat a line as the new_str: marker when it is exactly the field header
            // (i.e. nothing after "new_str:" or just whitespace). A content line like
            // "new_str: foo" that happens to start with "new_str:" would be ambiguous,
            // but requiring the value to be empty distinguishes field headers from content.
            if (line === 'new_str:' || line === 'new_str: ') {
                state = 'new';
            } else if (/^new_str:\s/.test(line)) {
                // "new_str: <inline value>" — treat as the marker with inline content
                state = 'new';
                const inline = line.slice('new_str:'.length).trim();
                if (inline) { newStrLines.push(inline); }
            } else {
                oldStrLines.push(line);
            }
        } else {
            newStrLines.push(line);
        }
    }

    // Strip only extra trailing blank lines — preserve a single trailing newline.
    while (oldStrLines.length > 1 && oldStrLines[oldStrLines.length - 1].trim() === '' && oldStrLines[oldStrLines.length - 2].trim() === '') { oldStrLines.pop(); }
    while (newStrLines.length > 1 && newStrLines[newStrLines.length - 1].trim() === '' && newStrLines[newStrLines.length - 2].trim() === '') { newStrLines.pop(); }

    if (!filepath || oldStrLines.length === 0) { return null; }

    return {
        type: 'edit_file',
        filepath,
        oldStr: oldStrLines.join('\n'),
        newStr: newStrLines.join('\n'),
    };
}

/**
 * Parse an mcp_call block body:
 *   server: <name>
 *   tool: <tool-name>
 *   param1: value1
 *   param2: ["json","array"]
 */
function parseMcpCallBlock(body: string): McpCallTool | null {
    let server = '';
    let tool = '';
    const args: Record<string, unknown> = {};

    const lines = body.split('\n');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) { i++; continue; }
        const key = line.slice(0, colonIdx).trim();
        const raw = line.slice(colonIdx + 1).trim();
        if (!key) { i++; continue; }

        if (key === 'server') { server = raw; i++; continue; }
        if (key === 'tool')   { tool   = raw; i++; continue; }

        if (!raw) { i++; continue; }

        const firstChar = raw[0];
        // Multi-line JSON: accumulate continuation lines until the JSON parses
        if (firstChar === '[' || firstChar === '{') {
            let accumulated = raw;
            let j = i + 1;
            let parsed: unknown | undefined;
            // Try single-line first
            try { parsed = JSON.parse(accumulated); } catch { /* keep accumulating */ }
            while (parsed === undefined && j < lines.length) {
                accumulated += '\n' + lines[j];
                j++;
                try { parsed = JSON.parse(accumulated); } catch { /* continue */ }
            }
            if (parsed !== undefined) {
                args[key] = parsed;
                i = j;
            } else {
                args[key] = raw; // give up, store raw
                i++;
            }
            continue;
        }

        // Scalar values
        try {
            if (firstChar === '"') {
                args[key] = JSON.parse(raw);
            } else if (raw === 'true')  { args[key] = true; }
            else if (raw === 'false') { args[key] = false; }
            else if (raw !== '' && !isNaN(Number(raw))) { args[key] = Number(raw); }
            else { args[key] = raw; }
        } catch {
            args[key] = raw;
        }
        i++;
    }

    if (!server || !tool) { return null; }
    return { type: 'mcp_call', server, tool, args };
}

/**
 * Said back for a tool block that could not be read (a required field missing, such as write_file without
 * `filepath:`). Dropping it silently left the model believing it had run, or guessing at what went wrong.
 */
export function unreadableFenceResult(type: string): string {
    return `[${type}] Not run: this block could not be read. A required field is missing or empty (for example \`filepath:\` for write_file and edit_file, \`command:\` for run_terminal). Write the block again, complete, in the format from the instructions.`;
}
