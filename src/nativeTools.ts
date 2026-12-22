import {
    criterionIds,
    ToolCall,
    UpdateTodoTool,
    lspToolFromArgs,
    desktopToolFromArgs,
} from './toolParser';
import { TEAM_ACTIONS, TEAM_TOOL_DESCRIPTION, teamToolFromArgs } from './teamTools';
import { DEBUG_ACTIONS, DEBUG_DESCRIPTION, debugToolFromArgs } from './debugTools';
import { ACCEPTANCE_DESCRIPTION, APP_TOOL_DESCRIPTION, BROWSER_EXPECT_DESCRIPTION, verifyToolFromArgs } from './verifyTools';

export type JsonSchema = Record<string, unknown>;

export interface NativeToolDefinition {
    name: ToolCall['type'];
    description: string;
    inputSchema: JsonSchema;
}

export interface NativeToolCall {
    id?: string;
    name: string;
    arguments: Record<string, unknown>;
    /** Gemini's signature of the call: it must be sent back with the call on later requests. */
    signature?: string;
}

const noArgs: JsonSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
};

const ALL_TOOLS: NativeToolDefinition[] = [
    {
        name: 'read_file',
        description: 'Read a workspace file by relative path. Prefer start_line/end_line around search matches for large files.',
        inputSchema: {
            type: 'object',
            properties: {
                filepath: { type: 'string', description: 'Workspace-relative file path.' },
                start_line: { type: 'integer', minimum: 1, description: 'Optional 1-based first line.' },
                end_line: { type: 'integer', minimum: 1, description: 'Optional 1-based last line. Reads are capped to a safe window.' },
            },
            required: ['filepath'],
            additionalProperties: false,
        },
    },
    {
        name: 'list_directory',
        description: 'List files and directories under a workspace-relative directory.',
        inputSchema: {
            type: 'object',
            properties: { dirpath: { type: 'string', description: 'Workspace-relative directory, or "." for the root.' } },
            required: ['dirpath'],
            additionalProperties: false,
        },
    },
    {
        name: 'write_file',
        description: 'Write the complete contents of a workspace file.',
        inputSchema: {
            type: 'object',
            properties: {
                filepath: { type: 'string', description: 'Workspace-relative file path.' },
                content: { type: 'string', description: 'Complete file contents.' },
            },
            required: ['filepath', 'content'],
            additionalProperties: false,
        },
    },
    {
        name: 'edit_file',
        description: 'Replace one uniquely identifiable string occurrence. Exact matching is preferred; a unique whitespace-only variation is accepted safely.',
        inputSchema: {
            type: 'object',
            properties: {
                filepath: { type: 'string' },
                old_str: { type: 'string', description: 'Exact existing text to replace.' },
                new_str: { type: 'string', description: 'Replacement text.' },
            },
            required: ['filepath', 'old_str', 'new_str'],
            additionalProperties: false,
        },
    },
    {
        name: 'run_terminal',
        description: 'Run a shell command in the workspace.',
        inputSchema: {
            type: 'object',
            properties: {
                command: { type: 'string' },
                verifies: { type: 'string', description: 'For a test run: the acceptance criteria it shows, e.g. "AC1 AC2". If it passes, Codico records them as met on its result; no separate acceptance verify is needed.' },
            },
            required: ['command'],
            additionalProperties: false,
        },
    },
    {
        name: 'search_files',
        description: 'Search text or a regular expression across workspace files.',
        inputSchema: {
            type: 'object',
            properties: {
                pattern: { type: 'string' },
                glob: { type: 'string', description: 'Optional include glob such as **/*.ts.' },
                regex: { type: 'boolean' },
            },
            required: ['pattern'],
            additionalProperties: false,
        },
    },
    {
        name: 'search_code',
        description: 'Ranked search of the whole repository: describe what you are looking for in words or identifiers ("where the retry delay is computed", "session token refresh") and get the best-matching definitions with file and line, the symbols they define and the files that import them. Use it first when you do not know where something is. Use search_files when you know the exact text.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Words or identifiers describing the code you are looking for.' },
                path: { type: 'string', description: 'Optional folder to search under, such as src/api.' },
                max_results: { type: 'integer', minimum: 1, maximum: 20, description: 'How many results (default 8).' },
            },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'find_files',
        description: 'Find files by name or glob under an optional directory.',
        inputSchema: {
            type: 'object',
            properties: {
                pattern: { type: 'string' },
                dirpath: { type: 'string' },
            },
            required: ['pattern'],
            additionalProperties: false,
        },
    },
    {
        name: 'get_diagnostics',
        description: 'Read VS Code diagnostics for one file or the workspace.',
        inputSchema: {
            type: 'object',
            properties: { filepath: { type: 'string' } },
            additionalProperties: false,
        },
    },
    {
        name: 'delegate',
        description: 'Hand a look-around task to a subagent that has its own conversation. It reads and searches (read-only) and returns a short report; what it read does not enter this conversation. Use it for questions that need many files read: how something works, where something is used, what a change would affect. Not for edits or commands.',
        inputSchema: {
            type: 'object',
            properties: {
                task: { type: 'string', description: 'A self-contained task: the subagent sees nothing of this conversation. Say what to find out and what to report (file paths, line numbers). Ask for exactly what you need and no more: every extra question (definitions, tests, related code) makes the subagent read more.' },
                agent: { type: 'string', description: 'Optional name of a project agent (.codico/agents) whose instructions the subagent follows.' },
            },
            required: ['task'],
            additionalProperties: false,
        },
    },
    {
        name: 'team',
        description: TEAM_TOOL_DESCRIPTION,
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: [...TEAM_ACTIONS] },
                role: { type: 'string', enum: ['developer', 'tester'], description: 'start: what the worker is (developer by default).' },
                name: { type: 'string', description: 'start: a short name for the worker after its part of the work (backend, frontend, api-tests). Workers can then be named in "worker".' },
                repo: { type: 'string', description: 'start: the repository the worker works in, when there are several. integrate: the repository the command runs in.' },
                command: { type: 'string', description: 'integrate: the integrated test command, run with every repository side by side.' },
                text: { type: 'string', description: 'start: the worker\'s complete, self-contained task. message: the text sent. review: what to look at most.' },
                worker: { type: 'string', description: 'The worker\'s name or id. start: an existing worker whose branch the new one starts from.' },
                workers: { type: 'array', items: { type: 'string' }, description: 'wait: the ids waited for; every unmerged worker when absent.' },
                timeout_seconds: { type: 'number', description: 'wait: how long at most (600 by default, 1800 at most).' },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
    {
        name: 'fetch_url',
        description: 'Fetch readable text from a public HTTP or HTTPS URL.',
        inputSchema: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
            additionalProperties: false,
        },
    },
    {
        name: 'web_search',
        description: 'Search the web for a query and get a short list of results (title, address, a line of text). Use it when you need something that is not in the workspace and you have no address for it: current documentation, an error message, a release. Read a result with fetch_url.',
        inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', description: 'A few specific words, as you would type them into a search engine.' } },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'remember',
        description: 'Save one short, durable fact about this project for later sessions (a convention, the command that runs the tests, where something non-obvious lives, a mistake to avoid). It is kept in .codico/memory.md and shown to you at the start of every session. Not for task progress, things obvious from the code, or secrets. With "replaces", correct or remove an existing note.',
        inputSchema: {
            type: 'object',
            properties: {
                note: { type: 'string', description: 'The fact, in one sentence. Leave empty together with "replaces" to remove a note.' },
                topic: { type: 'string', description: 'Heading to file it under: Conventions, Where things live, Commands, Mistakes to avoid, or another short heading.' },
                replaces: { type: 'string', description: 'A few words of an existing note that this one replaces (or that should be removed).' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'browser_navigate',
        description: 'Navigate the controlled browser to a URL.',
        inputSchema: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
            additionalProperties: false,
        },
    },
    {
        name: 'browser_click',
        description: 'Click a browser element by CSS selector or visible text.',
        inputSchema: {
            type: 'object',
            properties: { selector: { type: 'string' } },
            required: ['selector'],
            additionalProperties: false,
        },
    },
    {
        name: 'browser_type',
        description: 'Type text into a browser element.',
        inputSchema: {
            type: 'object',
            properties: {
                selector: { type: 'string' },
                text: { type: 'string' },
                submit: { type: 'boolean' },
            },
            required: ['selector', 'text'],
            additionalProperties: false,
        },
    },
    {
        name: 'browser_get_text',
        description: 'Read text from the current browser page.',
        inputSchema: {
            type: 'object',
            properties: { selector: { type: 'string' } },
            additionalProperties: false,
        },
    },
    { name: 'browser_screenshot', description: 'Capture the current browser page.', inputSchema: noArgs },
    {
        name: 'browser_expect',
        description: BROWSER_EXPECT_DESCRIPTION,
        inputSchema: {
            type: 'object',
            properties: {
                selector: { type: 'string', description: 'CSS selector of the element; the whole page when absent.' },
                text: { type: 'string', description: 'Text the element (or the page) must show.' },
                state: { type: 'string', enum: ['visible', 'hidden', 'exists', 'absent'] },
                timeout_ms: { type: 'number' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'app',
        description: APP_TOOL_DESCRIPTION,
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['start', 'stop', 'logs'] },
                command: { type: 'string' },
                url: { type: 'string', description: 'http://localhost:<port>/…' },
                timeout_seconds: { type: 'number', description: 'How long to wait for the address to answer (90 by default).' },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
    {
        name: 'acceptance',
        description: ACCEPTANCE_DESCRIPTION,
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['criteria', 'verify'] },
                // Text, one per line: a list of free-text items is where models write invalid JSON (repeated keys, unquoted text)
                criteria: { type: 'string', description: 'For action "criteria": the criteria, one per line.' },
                criterion: { type: 'string', description: 'AC1, AC2…' },
                result: { type: 'string', enum: ['pass', 'fail'] },
                evidence: { type: 'string', description: 'For action "verify": the evidence ids, e.g. "E1 E3".' },
                how: { type: 'string' },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
    { name: 'browser_close', description: 'Close the controlled browser.', inputSchema: noArgs },
    {
        name: 'mcp_call',
        description: 'Call a connected MCP server tool.',
        inputSchema: {
            type: 'object',
            properties: {
                server: { type: 'string' },
                tool: { type: 'string' },
                args: { type: 'object', additionalProperties: true },
            },
            required: ['server', 'tool'],
            additionalProperties: false,
        },
    },
    {
        name: 'lsp_symbol',
        description: 'Resolve a workspace symbol using VS Code language services.',
        inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
        },
    },
    {
        name: 'debug',
        description: DEBUG_DESCRIPTION,
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: [...DEBUG_ACTIONS] },
                config: { type: 'string', description: 'start: the name of a launch.json configuration.' },
                program: { type: 'string', description: 'start: a .js/.ts (Node) or .py (debugpy) file to run under the debugger.' },
                args: { type: 'array', items: { type: 'string' } },
                command: { type: 'string', description: 'start: a command (npm test, node --test x.test.js) run in the JavaScript debug terminal; every Node process it starts is debugged.' },
                exceptions: { type: 'string', enum: ['all', 'uncaught', 'none'], description: 'start: stop where an exception is thrown (all, the default, includes a failing test\'s).' },
                file: { type: 'string' },
                line: { type: 'number' },
                condition: { type: 'string', description: 'breakpoint: stop only when this is true.' },
                log_message: { type: 'string', description: 'breakpoint: log this ({expressions} in braces) instead of stopping.' },
                remove: { type: 'boolean' },
                step: { type: 'string', enum: ['over', 'into', 'out'] },
                expression: { type: 'string', description: 'evaluate: an expression in the frame where it stopped.' },
                timeout_seconds: { type: 'number', description: 'How long to wait for the program to stop or end (60 by default).' },
            },
            required: ['action'],
            additionalProperties: false,
        },
    },
    {
        name: 'debug_get_variables',
        description: 'Read variables from an active VS Code debug frame.',
        inputSchema: {
            type: 'object',
            properties: { frame_id: { type: 'number' } },
            additionalProperties: false,
        },
    },
    { name: 'debug_get_callstack', description: 'Read the active debug call stack.', inputSchema: noArgs },
    { name: 'debug_list_breakpoints', description: 'List VS Code breakpoints.', inputSchema: noArgs },
    {
        name: 'update_todo',
        description: 'Update the visible task checklist for a multi-step job.',
        inputSchema: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            status: { type: 'string', enum: ['pending', 'active', 'done', 'failed'] },
                            text: { type: 'string' },
                        },
                        required: ['status', 'text'],
                        additionalProperties: false,
                    },
                },
            },
            required: ['items'],
            additionalProperties: false,
        },
    },
];

const READ_ONLY = new Set<ToolCall['type']>([
    'delegate',
    'search_code',
    'read_file',
    'list_directory',
    'search_files',
    'find_files',
    'get_diagnostics',
    'fetch_url',
    'web_search',
    'lsp_symbol',
]);

/** What else may run in Ask and Plan mode: it changes nothing (a to-do list in the panel, reading a page already open, reading debugger state). */
const ALSO_READ_ONLY = new Set<string>(['update_todo', 'browser_get_text', 'browser_screenshot', 'debug_get_variables', 'debug_get_callstack', 'debug_list_breakpoints']);

/**
 * Whether a tool may run in Ask and Plan mode. An allow list: a tool that is not named here is refused, so a
 * tool added later (or one the model invents) cannot write, run a command or save a memory note while planning.
 */
export function isReadOnlyTool(type: string): boolean {
    return (READ_ONLY as Set<string>).has(type) || ALSO_READ_ONLY.has(type);
}

/** @param team the orchestrator of an agent team: only then is the `team` tool offered */
export function getNativeToolDefinitions(readOnly = false, team = false): NativeToolDefinition[] {
    return ALL_TOOLS.filter(tool => (!readOnly || READ_ONLY.has(tool.name)) && (team || tool.name !== 'team'));
}

/**
 * Phase policies are advisory. Fixed exploration/read counts must not remove
 * capabilities that may be required for correctness.
 */
const ACTION_PRIORITY: ToolCall['type'][] = [
    'edit_file',
    'write_file',
    'run_terminal',
    'get_diagnostics',
    'read_file',
    'search_files',
    'find_files',
    'list_directory',
];

const ACTION_DISCOVERY = new Set<ToolCall['type']>([
    'read_file',
    'search_files',
    'find_files',
    'list_directory',
    'fetch_url',
    'web_search',
    'lsp_symbol',
    'browser_get_text',
]);

/**
 * Action phase keeps every capability but makes the native-tool surface reflect
 * the phase: mutation/verification tools come first, while discovery tools are
 * explicitly described as a narrow escape hatch for one missing fact.
 */
export function restrictNativeToolsForAction(
    tools: NativeToolDefinition[],
    explorationClosed = false,
    focusedReadExhausted = false,
): NativeToolDefinition[] {
    const priority: ToolCall['type'][] = explorationClosed
        ? focusedReadExhausted
            ? ['edit_file', 'write_file', 'run_terminal', 'get_diagnostics']
            : ['edit_file', 'search_files', 'read_file', 'write_file', 'run_terminal', 'get_diagnostics']
        : ACTION_PRIORITY;
    const rank = new Map(priority.map((name, index) => [name, index]));
    const available = explorationClosed
        ? tools.filter(tool =>
            (
                !ACTION_DISCOVERY.has(tool.name) ||
                tool.name === 'read_file' ||
                tool.name === 'search_files'
            ) &&
            !(focusedReadExhausted && (tool.name === 'read_file' || tool.name === 'search_files')))
        : tools;

    return available
        .map(tool => {
            if (tool.name === 'search_files' && explorationClosed) {
                return {
                    ...tool,
                    description: 'Focused action locator. Set glob to exactly one file that you already read (for example src/agentProvider.ts); use the search only to find relevant line locations. Repo-wide globs are blocked. Then use at most one bounded read_file range before editing.',
                };
            }

            if (tool.name === 'read_file' && explorationClosed) {
                return {
                    ...tool,
                    description: 'Focused action source read. Use an explicit start_line/end_line on an already identified file to obtain exact edit context, then edit immediately. Do not restart broad repository exploration.',
                };
            }

            if (ACTION_DISCOVERY.has(tool.name)) {
                return {
                    ...tool,
                    description: `Action phase escape hatch: use ${tool.name} only when one concrete missing fact prevents a safe edit. Do not repeat evidence already inspected; close that fact, then edit immediately. ${tool.description}`,
                };
            }

            if (tool.name === 'edit_file') {
                return {
                    ...tool,
                    description: 'Preferred action-phase tool. Make the smallest exact code change supported by the evidence already gathered.',
                };
            }

            if (tool.name === 'write_file') {
                return {
                    ...tool,
                    description: 'Action-phase mutation tool for complete-file rewrites when a precise edit_file replacement is not appropriate.',
                };
            }

            if (tool.name === 'run_terminal') {
                return {
                    ...tool,
                    description: 'Run the narrowest test/build/diagnostics command after a code change. Before editing, use terminal inspection only for one concrete missing fact.',
                };
            }

            return tool;
        })
        .sort((a, b) => (rank.get(a.name) ?? 100) - (rank.get(b.name) ?? 100));
}

export function restrictNativeToolsForVerification(
    tools: NativeToolDefinition[],
    filepath?: string,
    readNeeded = true,
    integrationPending = false,
): NativeToolDefinition[] {
    const priority: ToolCall['type'][] = integrationPending
        ? ['edit_file', 'read_file', 'run_terminal', 'get_diagnostics', 'search_files', 'find_files', 'list_directory']
        : readNeeded
            ? ['read_file', 'edit_file', 'run_terminal', 'get_diagnostics', 'search_files', 'find_files', 'list_directory']
            : ['run_terminal', 'edit_file', 'read_file', 'get_diagnostics', 'search_files', 'find_files', 'list_directory'];
    const rank = new Map(priority.map((name, index) => [name, index]));

    return tools
        .map(tool => {
            if (tool.name === 'read_file') {
                return {
                    ...tool,
                    description: integrationPending
                        ? `Integration recovery: inspect only the exact current range in ${filepath ?? 'the edited file'} needed to wire the unresolved imported helper, then edit immediately.`
                        : readNeeded
                            ? filepath
                                ? `Verification priority: re-read edited file ${filepath} and reconcile its changed control flow with normal success/completion/terminal/cancellation paths. Dependency reads remain available when needed.`
                                : 'Verification priority: re-read the edited control flow and reconcile its invariants.'
                            : 'Verification discovery: read only a concrete unresolved range/dependency. The edited control-flow audit is already complete.',
                };
            }

            if (tool.name === 'edit_file') {
                return {
                    ...tool,
                    description: integrationPending
                        ? `Blocking integration fix: wire the newly imported helper into the real behavior path in ${filepath ?? 'the edited file'}, or remove the import. Prefer this tool now.`
                        : filepath
                            ? `Verification mutation: revise ${filepath} first if its acceptance or preservation invariant is wrong. Avoid mutating sibling files until this edit is verified.`
                            : 'Verification mutation: revise the current edited component before broadening.',
                };
            }

            if (tool.name === 'write_file') {
                return {
                    ...tool,
                    description: 'Verification mutation for a necessary complete-file rewrite. Keep focus on the current edited component until verified.',
                };
            }

            if (tool.name === 'run_terminal') {
                return {
                    ...tool,
                    description: readNeeded
                        ? 'Verification command. For lifecycle/state edits, first audit the edited control flow; then run the narrowest behavior-level test. Static builds alone do not prove terminal semantics.'
                        : 'Preferred verification tool. Run the narrowest behavior-level test for lifecycle/state edits; diagnostics/build/lint are static evidence only.',
                };
            }

            if (tool.name === 'get_diagnostics') {
                return {
                    ...tool,
                    description: 'Static verification only. Useful for compile/type errors, but it does not prove runtime lifecycle or terminal-state behavior.',
                };
            }

            return tool;
        })
        .sort((a, b) => (rank.get(a.name) ?? 100) - (rank.get(b.name) ?? 100));
}

export function nativeToolsForAgentPhase(
    tools: NativeToolDefinition[],
    explorationLocked: boolean,
    verificationPending: boolean,
    verificationFile?: string,
    verificationReadAllowed = true,
    integrationPending = false,
    explorationClosed = false,
    focusedReadExhausted = false,
): NativeToolDefinition[] {
    if (verificationPending) {
        return restrictNativeToolsForVerification(
            tools,
            verificationFile,
            verificationReadAllowed,
            integrationPending,
        );
    }

    if (explorationLocked) {
        return restrictNativeToolsForAction(tools, explorationClosed, focusedReadExhausted);
    }
    return tools;
}

function positiveIntArg(args: Record<string, unknown>, key: string): number | undefined {
    const value = args[key];
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function stringArg(args: Record<string, unknown>, key: string, allowEmpty = false): string | undefined {
    const value = args[key];
    if (typeof value !== 'string') { return undefined; }
    if (!allowEmpty && value.length === 0) { return undefined; }
    return value;
}

/** The answer to a dialog a browser step opens (the CLI): text for a prompt, true to accept, false to dismiss. */
function dialogArg(args: Record<string, unknown>): { dialog?: string | boolean } {
    return typeof args.dialog === 'boolean' || typeof args.dialog === 'string' ? { dialog: args.dialog } : {};
}

export function nativeToolCallToToolCall(call: NativeToolCall): ToolCall | null {
    const args = call.arguments ?? {};
    switch (call.name) {
        case 'read_file': {
            const filepath = stringArg(args, 'filepath');
            return filepath ? {
                type: 'read_file',
                filepath,
                startLine: positiveIntArg(args, 'start_line'),
                endLine: positiveIntArg(args, 'end_line'),
            } : null;
        }
        case 'list_directory': {
            const dirpath = stringArg(args, 'dirpath') ?? '.';
            return { type: 'list_directory', dirpath };
        }
        case 'write_file': {
            const filepath = stringArg(args, 'filepath');
            const content = stringArg(args, 'content', true);
            return filepath !== undefined && content !== undefined ? { type: 'write_file', filepath, content } : null;
        }
        case 'edit_file': {
            const filepath = stringArg(args, 'filepath');
            const oldStr = stringArg(args, 'old_str', true);
            const newStr = stringArg(args, 'new_str', true);
            return filepath !== undefined && oldStr !== undefined && newStr !== undefined
                ? { type: 'edit_file', filepath, oldStr, newStr }
                : null;
        }
        case 'run_terminal': {
            const command = stringArg(args, 'command');
            const verifies = criterionIds(Array.isArray(args.verifies) ? args.verifies.filter(item => typeof item === 'string').join(' ') : typeof args.verifies === 'string' ? args.verifies : '');
            return command ? { type: 'run_terminal', command, ...(verifies.length ? { verifies } : {}) } : null;
        }
        case 'search_files': {
            const pattern = stringArg(args, 'pattern');
            if (!pattern) { return null; }
            const glob = stringArg(args, 'glob');
            return { type: 'search_files', pattern, glob, isRegex: args.regex === true };
        }
        case 'find_files': {
            const pattern = stringArg(args, 'pattern');
            if (!pattern) { return null; }
            return { type: 'find_files', pattern, dirpath: stringArg(args, 'dirpath') };
        }
        case 'get_diagnostics':
            return { type: 'get_diagnostics', filepath: stringArg(args, 'filepath') };
        case 'search_code': {
            const query = stringArg(args, 'query');
            const pathPrefix = stringArg(args, 'path');
            const max = typeof args.max_results === 'number' && args.max_results > 0 ? Math.floor(args.max_results) : undefined;
            return query ? { type: 'search_code', query, ...(pathPrefix ? { path: pathPrefix } : {}), ...(max ? { maxResults: max } : {}) } : null;
        }
        case 'delegate': {
            const task = stringArg(args, 'task');
            const agent = stringArg(args, 'agent');
            return task ? { type: 'delegate', task, ...(agent ? { agent } : {}) } : null;
        }
        case 'team':
            return teamToolFromArgs(args);
        case 'debug':
            return debugToolFromArgs(args);
        case 'app': case 'browser_expect': case 'acceptance':
            return verifyToolFromArgs(call.name, args);
        case 'fetch_url': {
            const url = stringArg(args, 'url');
            return url ? { type: 'fetch_url', url } : null;
        }
        case 'web_search': {
            const query = stringArg(args, 'query');
            return query ? { type: 'web_search', query } : null;
        }
        case 'remember': {
            const note = stringArg(args, 'note'); const topic = stringArg(args, 'topic'); const replaces = stringArg(args, 'replaces');
            return note || replaces ? { type: 'remember', ...(note ? { note } : {}), ...(topic ? { topic } : {}), ...(replaces ? { replaces } : {}) } : null;
        }
        case 'browser_navigate': {
            const url = stringArg(args, 'url');
            return url ? { type: 'browser_navigate', url, ...dialogArg(args) } : null;
        }
        case 'browser_click': {
            const selector = stringArg(args, 'selector');
            return selector ? { type: 'browser_click', selector, ...dialogArg(args) } : null;
        }
        case 'browser_type': {
            const selector = stringArg(args, 'selector');
            const text = stringArg(args, 'text', true);
            return selector !== undefined && text !== undefined
                ? { type: 'browser_type', selector, text, submit: args.submit === true, ...dialogArg(args) }
                : null;
        }
        case 'browser_get_text':
            return { type: 'browser_get_text', selector: stringArg(args, 'selector') };
        case 'browser_screenshot': {
            const baseline = typeof args.baseline === 'string' && /^[\w.-]{1,60}$/.test(args.baseline) ? args.baseline : undefined;
            const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
            return { type: 'browser_screenshot', ...(baseline ? { baseline } : {}), ...(args.update === true ? { update: true } : {}), ...(selector ? { selector } : {}) };
        }
        case 'browser_close':
            return { type: 'browser_close' };
        case 'mcp_call': {
            const server = stringArg(args, 'server');
            const tool = stringArg(args, 'tool');
            const rawArgs = args.args;
            return server && tool
                ? { type: 'mcp_call', server, tool, args: rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {} }
                : null;
        }
        case 'lsp_symbol': {
            const query = stringArg(args, 'query');
            return query ? { type: 'lsp_symbol', query } : null;
        }
        case 'lsp':
            return lspToolFromArgs(args);
        case 'desktop':
            return desktopToolFromArgs(args);
        case 'debug_get_variables': {
            const raw = args.frame_id;
            return { type: 'debug_get_variables', frameId: typeof raw === 'number' && Number.isInteger(raw) ? raw : undefined };
        }
        case 'debug_get_callstack':
            return { type: 'debug_get_callstack' };
        case 'debug_list_breakpoints':
            return { type: 'debug_list_breakpoints' };
        case 'update_todo': {
            if (!Array.isArray(args.items)) { return null; }
            const allowed = new Set<UpdateTodoTool['items'][number]['status']>(['pending', 'active', 'done', 'failed']);
            const items: UpdateTodoTool['items'] = [];
            for (const item of args.items) {
                if (!item || typeof item !== 'object') { continue; }
                const status = (item as { status?: unknown }).status;
                const text = (item as { text?: unknown }).text;
                if (typeof status === 'string' && allowed.has(status as UpdateTodoTool['items'][number]['status']) && typeof text === 'string' && text.trim()) {
                    items.push({ status: status as UpdateTodoTool['items'][number]['status'], text: text.trim() });
                }
            }
            return items.length > 0 ? { type: 'update_todo', items } : null;
        }
        default:
            return null;
    }
}

interface OpenAIDeltaToolCall {
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
}

/**
 * A tool call's JSON arguments. Once the call is complete, small slips models make are repaired
 * (a doubled or stray comma, one before a closing brace); anything else still fails.
 */
export function parseArguments(text: string, complete = true): unknown {
    try { return JSON.parse(text); } catch (error) {
        if (!complete) { throw error; }
        return JSON.parse(text.replace(/,(\s*,)+/g, ',').replace(/,\s*([}\]])/g, '$1').replace(/([{\[])\s*,/g, '$1'));
    }
}

export class OpenAIToolCallAccumulator {
    private readonly _calls = new Map<number, { id?: string; name: string; args: string; emitted: boolean }>();

    add(delta: OpenAIDeltaToolCall): void {
        const index = delta.index ?? 0;
        const current = this._calls.get(index) ?? { name: '', args: '', emitted: false };
        if (delta.id) { current.id = delta.id; }
        if (delta.function?.name) { current.name += delta.function.name; }
        if (delta.function?.arguments) { current.args += delta.function.arguments; }
        this._calls.set(index, current);
    }

    get hasPending(): boolean {
        return [...this._calls.values()].some(call => !call.emitted && Boolean(call.name));
    }

    pendingNames(): string[] {
        return [...this._calls.values()].filter(call => !call.emitted && call.name).map(call => call.name);
    }

    /** The start and end of the first unreadable call's arguments, as received, so the error shows what went wrong. */
    pendingSample(): string {
        const call = [...this._calls.values()].find(c => !c.emitted && c.name);
        const text = call ? JSON.stringify(call.args) : '';
        return text.length <= 240 ? text : `${text.slice(0, 160)} … ${text.slice(-80)}`;
    }

    flushReady(final = false): NativeToolCall[] {
        const ready: NativeToolCall[] = [];
        for (const [, call] of [...this._calls.entries()].sort((a, b) => a[0] - b[0])) {
            if (call.emitted || !call.name) { continue; }
            try {
                const parsed = call.args.trim() ? parseArguments(call.args, final) : {};
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { continue; }
                call.emitted = true;
                ready.push({ id: call.id, name: call.name, arguments: parsed as Record<string, unknown> });
            } catch {
                // Arguments can still be partial while streaming; leave it pending.
            }
        }
        return ready;
    }
}

/**
 * Models with native tool calling sometimes call `clarify` as a function, although
 * clarifying questions are a `<clarify>` block in the reply, not a tool. Converts
 * such a call into that block so the question renders and the turn waits for the
 * user. Returns null when the call is not a usable clarify call.
 */
export function nativeClarifyBlock(call: NativeToolCall): string | null {
    if (call.name !== 'clarify') { return null; }
    const args = call.arguments ?? {};
    const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
    const question = oneLine(args.question);
    if (!question) { return null; }
    const options = (Array.isArray(args.options) ? args.options : [])
        .map(o => oneLine(typeof o === 'object' && o !== null ? (o as Record<string, unknown>).label : o))
        .filter(Boolean);
    const multi = args.type === 'multi' || args.multi === true || args.multiple === true;
    const freeInput = args.free_input === true || args.freeInput === true || options.length === 0;
    const lines = ['<clarify>', `question: ${question}`, `type: ${multi ? 'multi' : 'single'}`];
    if (options.length > 0) { lines.push('options:', ...options.map(o => `- ${o}`)); }
    lines.push(`free_input: ${freeInput}`, '</clarify>');
    return lines.join('\n');
}

/**
 * Tool result returned to the model for a native call that names an unknown tool
 * or has unusable arguments, so it can correct the call instead of the turn ending.
 */
/** The input schema of a tool, by name (undefined for a name that is no tool). */
export function nativeToolSchema(name: string): JsonSchema | undefined {
    return ALL_TOOLS.find(tool => tool.name === name)?.inputSchema;
}

export function invalidNativeCallResult(call: NativeToolCall): string {
    const known = ALL_TOOLS.find(tool => tool.name === call.name);
    if (!known) {
        return `[${call.name}] Error: there is no tool named "${call.name}". Available tools: ` +
            `${ALL_TOOLS.map(tool => tool.name).join(', ')}. To ask the user a clarifying question, ` +
            'write a <clarify> block in your reply instead of calling a tool.';
    }
    const required = Array.isArray(known.inputSchema.required) ? (known.inputSchema.required as string[]) : [];
    const received = JSON.stringify(call.arguments ?? {}).slice(0, 500);
    return `[${call.name}] Error: missing or invalid arguments. Required: ${required.join(', ') || 'none'}. ` +
        `Received: ${received}. Fix the arguments and call the tool again.`;
}

export const NATIVE_TOOL_PROMPT = `
Provider-native function/tool calling is enabled for this request.
Use native tool calls instead of writing fenced tool blocks whenever you need a tool.
The fenced formats in the base prompt are compatibility fallback documentation only.
Do not describe a tool call without issuing it. Issue independent reads and searches as several tool calls in the same response. Continue autonomously after the results.
Clarifying questions are not a tool: to ask one, write the <clarify> block in your reply text and do not call any tool in that reply.
`;
