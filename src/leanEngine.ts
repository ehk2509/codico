import * as fs from 'fs';
import * as path from 'path';
import { Approvals } from './approvals';
import type { TurnHost } from './agentTurn';
import { ExtensionMessage } from './chatProtocol';
import { parseDirectModelId } from './directProviderClient';
import { EvaluationToolTraceEvent } from './evaluationMetrics';
import { computeLineDiff } from './lineDiff';
import { ChatMessage, MessageContentPart } from './openRouterClient';
import { PassportRecorder } from './patchPassport';
import { KEY_FOR_PROVIDER, StandaloneAgent, StandaloneEvent } from './standalone/agent';
import { ToolCall } from './toolParser';
import { ReviewAnswer, ReviewRequest } from './standalone/nodeWorkspace';
import { ProjectContext } from './standalone/projectContext';
import { steerNote } from './steering';
import { TaskUsage } from './taskUsage';

/**
 * The lean engine (`codico.agentEngine: lean`): a request runs on the CLI's agent loop (StandaloneAgent),
 * with its review of each change on, instead of the extension's own loop. On Codico's coding eval the CLI
 * with its review solved as many tasks as the extension with about two thirds of its tokens and time.
 *
 * The extension keeps what is its own: the model and its keys, the approval cards, the chat panel, the
 * change report and the evaluation counters, and the tools it runs itself (hostedTools). The agent keeps its
 * conversation for the chat thread, so a follow-up goes on from where it ended.
 */

/**
 * The tools a request on the lean engine runs through the extension's own (its dispatcher), not the agent's
 * workspace: file changes (their approval card, undo, open editors, hooks), commands (the terminal's live output,
 * remembered approvals, the command sandbox, project hooks, and asking again after web or MCP content), memory notes,
 * the app and the browser that checks it, the debugger, and web search and MCP servers when there are any. The
 * agent's own tools keep what its loop was measured with: reading, searching, its task list and its helpers.
 */
export function hostedTools(options: { webSearch: boolean; mcp: boolean }): string[] {
    return ['write_file', 'edit_file', 'run_terminal', 'remember', 'fetch_url', 'app',
        'browser_navigate', 'browser_click', 'browser_type', 'browser_get_text', 'browser_screenshot', 'browser_expect', 'browser_close',
        'debug', 'debug_get_variables', 'debug_get_callstack', 'debug_list_breakpoints',
        ...(options.webSearch ? ['web_search'] : []), ...(options.mcp ? ['mcp_call'] : [])];
}

/**
 * A command's result from the extension's terminal tool (workspaceTools.ts) in the agent's own wording: its first
 * line is the exit code, or says the command timed out or was stopped, which is how the agent's checks tell a test
 * that passed; a refusal starts with "Denied:". A project hook's refusal is the same in both.
 */
export function cliCommandResult(command: string, result: string): string {
    const head = `[run_terminal: ${command}]`;
    const after = (prefix: string) => result.slice(prefix.length);
    if (result.startsWith(`${head}\nExit: `)) {
        const rest = after(`${head}\nExit: `);
        const end = rest.indexOf('\n');
        return end === -1 ? `Exit code: ${rest}\n` : `Exit code: ${rest.slice(0, end)}\n${rest.slice(end + 1)}`;
    }
    if (result.startsWith(`${head}\n(timed out`)) { return `Exit code: null (timed out)\n${after(`${head}\n`)}`; }
    if (result.startsWith(`${head} Stopped by user.`)) { return `Exit code: null (stopped)\n${after(`${head} Stopped by user.`).replace(/^\n/, '')}`; }
    if (result.startsWith(`${head} ERROR: `)) { return `Tool error: ${after(`${head} ERROR: `)}`; }
    if (result.startsWith('[run_terminal] Denied by user:')) { return 'Denied: user did not approve command'; }
    // Not run: the sandbox the user requires is not available here
    if (result.startsWith(`${head} `)) { return `Denied: ${after(`${head} `)}`; }
    return result;
}

/** The text of a message's content, its images left out. */
function contentText(content: string | MessageContentPart[]): string {
    return typeof content === 'string' ? content : content.map(part => part.type === 'text' ? part.text : '').join('\n');
}

/**
 * A thread's conversation as an agent starts from it: each request and the reply that ended it. What came between
 * (the classic loop's tool calls and their results, its notes) is left out: a provider refuses a tool call sent
 * without its result, and the agent reads the files again as they are now. A request carries the id of its turn;
 * in a thread from before there were ids, it is a message from the user that is not one of the loop's notes.
 */
export function threadConversation(history: readonly ChatMessage[]): ChatMessage[] {
    const conversation: ChatMessage[] = [];
    let reply: ChatMessage | undefined;
    const close = () => { if (reply) { conversation.push(reply); reply = undefined; } };
    for (const message of history) {
        if (message.role === 'user' && (message.turnId || !contentText(message.content).trimStart().startsWith('['))) {
            close();
            // A request that got no reply (it was stopped): the next one joins it, so that the turns still alternate
            const last = conversation[conversation.length - 1];
            if (last?.role === 'user') {
                conversation[conversation.length - 1] = { role: 'user', content: typeof last.content === 'string' && typeof message.content === 'string'
                    ? `${last.content}\n\n${message.content}`
                    : [...(typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content),
                        ...(typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content)] };
            } else {
                conversation.push({ role: 'user', content: message.content });
            }
        } else if (message.role === 'assistant' && !message.nativeToolCalls?.length && contentText(message.content).trim() && conversation.length) {
            reply = { role: 'assistant', content: message.content };
        }
    }
    close();
    return conversation;
}

/** How many chat threads keep their agent (the most recently used). */
const KEPT_THREADS = 20;

/** Words the agent shows while it works between replies; any other `thinking` event is the model's reasoning. */
const STATUS_WORDS = new Set(['Thinking', 'Continuing', 'Verifying', 'Reviewing', 'Compacting']);

/** What the engine needs from the panel's provider. */
export interface LeanHost {
    post(message: ExtensionMessage): void;
    approvals: Approvals;
    passport(): PassportRecorder;
    usage: TaskUsage;
    /**
     * The tools the extension runs itself (hostedTools), and how: their approval cards, panel cards and change report
     * are its own; `run` gives the result text. The others run in the agent's workspace, and this engine asks and reports for them.
     */
    tools?: { names: readonly string[]; run(tool: ToolCall, signal: AbortSignal): Promise<string> };
    /** The editor's documents with unsaved changes: the agent reads them as the editor has them. */
    unsavedDocuments?(): Array<{ file: string; text: string }>;
    /** The evaluation counters: a tool call (by its step), a request's tokens, a file written, a review of the change. */
    counted?: { tool(event: EvaluationToolTraceEvent): void; tokens(prompt: number, completion: number): void; fileWritten(): void; review?(step: number, problems: number): void };
    /** A message the user sent while the agent works, taken once: the agent reads it at its next step. */
    takeSteer?(): string;
}

/** One request: what was asked, with which model, and where it is shown. */
export interface LeanRequest {
    /** The chat thread: its agent keeps the conversation. */
    conversation: string;
    /** The thread's conversation so far, for an agent that starts on it (a thread opened again). */
    earlier: ChatMessage[];
    text: string;
    images?: string[];
    cwd: string;
    model: string;
    apiKey?: string;
    directApiKey?: string;
    ollamaUrl?: string;
    effort: 'low' | 'medium' | 'high';
    /** The panel message the reply is shown in. */
    msgId: string;
    signal: AbortSignal;
    /** Someone can answer a question (<clarify>); false in an evaluation, where nobody can. */
    canAsk: boolean;
    /** The user's own instructions (codico.systemPrompt). */
    extraInstructions?: string;
    /** The model that reviews each change; the request's model when not set. */
    reviewerModel?: string;
    /** Seconds a command may run (the extension's terminal timeout). */
    commandTimeoutSeconds: number;
    /** The most model requests (codico.maxIterations); 0 or none: the CLI's own limit, 100. */
    maxSteps?: number;
}

export interface LeanResult {
    answer: string;
    /** The model requests the request made, the reviewer's aside. */
    steps: number;
    /** The agent's conversation, tool calls and results included. */
    history: ChatMessage[];
}

/** The keys of the request's model, by the environment variable the CLI would read them from. */
export function leanKeys(request: Pick<LeanRequest, 'model' | 'apiKey' | 'directApiKey'>): Record<string, string | undefined> {
    const keys: Record<string, string | undefined> = {};
    if (request.apiKey) { keys.OPENROUTER_API_KEY = request.apiKey; }
    const direct = parseDirectModelId(request.model);
    const name = direct ? KEY_FOR_PROVIDER[direct.providerId] : undefined;
    if (name && request.directApiKey) { keys[name] = request.directApiKey; }
    return keys;
}

/** A path as the file system knows it (a folder reached through a symbolic link has another path for the same file). */
function realPath(file: string): string {
    try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

/** The unsaved text of `file`, if an editor holds one. */
export function unsavedText(documents: Array<{ file: string; text: string }>, file: string): string | undefined {
    const wanted = realPath(file);
    const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    return documents.find(document => same(realPath(document.file), wanted))?.text;
}

/** The text of a file now, or '' when it does not exist (yet). */
function textOf(file: string): string {
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

export class LeanEngine {
    /** One agent per chat thread: it keeps the conversation between requests. */
    private readonly agents = new Map<string, StandaloneAgent>();
    /** Each thread as its agent's last request left it (its threadConversation). */
    private readonly left = new Map<string, string>();

    /** A thread was cleared or deleted: its agent goes with it. */
    forget(conversation?: string): void {
        if (conversation === undefined) { this.agents.clear(); this.left.clear(); } else { this.agents.delete(conversation); this.left.delete(conversation); }
    }

    /** The thread as a request left it (its history once the answer is in): its agent goes on from there, unless the thread changes meanwhile. */
    leftAt(conversation: string, history: readonly ChatMessage[]): void {
        this.left.set(conversation, JSON.stringify(threadConversation(history)));
    }

    async run(host: LeanHost, request: LeanRequest): Promise<LeanResult> {
        const { msgId } = request;
        // The thread is not as its agent left it (cleared, rewound, a message edited, deleted or regenerated, a request
        // stopped, a turn on the classic loop): the agent starts again from the thread as it is now
        const left = this.left.get(request.conversation);
        if (left !== undefined && left !== JSON.stringify(request.earlier)) { this.forget(request.conversation); }
        // What the reply shows so far, so the complete text of a reply adds only what was not streamed
        let streamed = '';
        let answer = '';
        let step = 0;
        // Each file's content when a change to it started, for the change report
        const before = new Map<string, string>();
        const started = new Map<string, StandaloneEvent>();
        // The extension's own tools show their cards and record their changes themselves
        const hosted = (tool: string): boolean => !!host.tools?.names.includes(tool);
        let agent: StandaloneAgent | undefined;
        // A message the user sent meanwhile goes to the agent, which reads it at its next step
        const steer = (): void => { const text = host.takeSteer?.(); if (text && agent) { agent.steer(text); } };
        const onEvent = (event: StandaloneEvent): void => {
            switch (event.type) {
                case 'delta':
                    if (event.text) { streamed += event.text; host.post({ type: 'appendContent', id: msgId, text: event.text }); }
                    return;
                case 'text': {
                    const text = event.text ?? '';
                    // A note the agent added after the stream (what its checks showed): only that is new
                    const rest = text.startsWith(streamed) ? text.slice(streamed.length) : streamed ? `\n\n${text}` : text;
                    if (rest.trim()) { host.post({ type: 'appendContent', id: msgId, text: rest }); }
                    if (text.trim()) { answer = text; }
                    streamed = '';
                    return;
                }
                case 'thinking':
                    if (!event.text) { return; }
                    if (STATUS_WORDS.has(event.text)) { host.post({ type: 'activity', text: `${event.text}\u2026` }); }
                    else { host.post({ type: 'appendThinking', id: msgId, text: event.text }); }
                    return;
                case 'usage': {
                    step++;
                    const prompt = event.promptTokens ?? 0;
                    const completion = event.completionTokens ?? 0;
                    host.usage.add(prompt + completion, event.costUsd, 0, prompt, completion);
                    host.counted?.tokens(prompt, completion);
                    host.post({ type: 'tokenUsage', promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
                        taskTokens: host.usage.tokens, taskRequests: host.usage.requests, taskCostUsd: host.usage.costUsd });
                    host.post({ type: 'stepProgress', id: msgId, step });
                    steer();
                    return;
                }
                case 'toolStart': {
                    const tool = event.tool ?? 'tool';
                    if (event.callId) { started.set(event.callId, event); }
                    host.counted?.tool({ step: Math.max(1, step), tool, target: (event.text ?? '').slice(0, 200) });
                    host.post({ type: 'activity', text: null });
                    if (hosted(tool) || tool === 'update_todo') { return; }
                    if ((tool === 'write_file' || tool === 'edit_file') && event.text) { before.set(event.text, textOf(path.resolve(request.cwd, event.text))); }
                    host.post({ type: 'toolStart', id: msgId, tool, label: event.text || tool });
                    return;
                }
                case 'toolResult': {
                    const tool = event.tool ?? 'tool';
                    steer();
                    if (hosted(tool)) { return; }
                    // The agent's task list is the panel's
                    if (tool === 'update_todo') { if (event.items) { host.post({ type: 'todoUpdate', id: msgId, items: event.items }); } return; }
                    const text = event.text ?? '';
                    const target = event.argument || (event.callId ? started.get(event.callId)?.text : '') || '';
                    if (tool === 'run_terminal') {
                        // The result starts with the command's exit code
                        const exit = /^Exit code: (-?\d+)/.exec(text);
                        host.passport().recordCommand(target, exit ? Number(exit[1]) : (event.ok ? 0 : null), text.replace(/^Exit code:[^\n]*\n?/, ''));
                    } else if ((tool === 'write_file' || tool === 'edit_file') && event.ok && target) {
                        const file = path.resolve(request.cwd, target);
                        host.passport().recordChange(target, before.get(target) ?? null, textOf(file));
                        host.counted?.fileWritten();
                    }
                    host.post({ type: 'toolResult', id: msgId, tool, label: target || tool, success: event.ok !== false,
                        ...(event.ok === false ? { error: text.split('\n', 1)[0].slice(0, 300) } : {}), ...(event.diff?.text ? { diff: event.diff.text } : {}) });
                    return;
                }
                case 'review': {
                    const findings = event.findings ?? [];
                    const note = event.ok === false ? `The review could not be done${event.text ? `: ${event.text}` : ''}.`
                        : findings.length ? `Review: ${findings.length} problem${findings.length === 1 ? '' : 's'}${event.final ? '' : '; Codico fixes them'}\n${findings.map(f => `- ${f}`).join('\n')}`
                            : 'Review: no problems found.';
                    host.post({ type: 'appendContent', id: msgId, text: `\n\n> ${note.replace(/\n/g, '\n> ')}\n\n` });
                    if (event.ok !== false) { host.counted?.review?.(Math.max(1, step), findings.length); }
                    return;
                }
                // The model reads the message now: the panel has nothing left to send when the reply ends
                case 'steered':
                    if (event.text) { host.post({ type: 'appendContent', id: msgId, text: steerNote(event.text) }); host.post({ type: 'queuedDelivered' }); }
                    return;
                case 'compacted':
                case 'model':
                    if (event.text) { host.post({ type: 'appendContent', id: msgId, text: `\n\n> ${event.text}\n\n` }); }
                    return;
                default:
                    return;
            }
        };

        // Past the user's token budget, the agent stops between steps until the user says to go on (codico.taskTokenBudget)
        const pause = async (signal: AbortSignal): Promise<boolean> => {
            if (!host.usage.budgetExceeded) { return true; }
            const keepGoing = await host.approvals.askCheckpoint(msgId, step, signal, host.usage.budgetPrompt());
            if (keepGoing) { host.usage.extendBudget(); }
            return keepGoing;
        };
        agent = this.agentFor(host, request, onEvent, pause);
        try {
            const reply = await agent.run(request.text, request.signal, request.images ?? []);
            // A message that came too late for this request stays in the panel, which sends it next
            agent.takePendingSteers();
            return { answer: answer || reply, steps: agent.lastSteps, history: agent.history };
        } finally {
            host.post({ type: 'activity', text: null });
        }
    }

    /** The thread's agent, set up for this request (its model, effort and panel may have changed since the last). */
    private agentFor(host: LeanHost, request: LeanRequest, onEvent: (event: StandaloneEvent) => void, pause: (signal: AbortSignal) => Promise<boolean>): StandaloneAgent {
        const previous = this.agents.get(request.conversation);
        const agent = new StandaloneAgent({
            cwd: request.cwd,
            model: request.model,
            keys: leanKeys(request),
            ollamaUrl: request.ollamaUrl,
            effort: request.effort,
            // Every edit and command is asked on its card, unless the user allowed them all
            permissions: 'all',
            approve: async (kind, description) => kind === 'command'
                ? this.askCommand(host, request.msgId, description.replace(/^Run (?:command: )?/, ''))
                : (await host.approvals.askWrite({ id: request.msgId, filepath: description.split('\n', 1)[0], diff: description, editableContent: '' })).granted,
            review: (kind, description, asked) => this.review(host, request, kind, description, asked),
            hostTools: host.tools ? { names: host.tools.names, run: (tool, signal) => this.hosted(host, request, tool, signal) } : undefined,
            unsaved: host.unsavedDocuments ? file => unsavedText(host.unsavedDocuments!(), file) : undefined,
            maxSteps: request.maxSteps && request.maxSteps > 0 ? request.maxSteps : 100,
            commandTimeoutSeconds: request.commandTimeoutSeconds,
            project: new ProjectContext(request.cwd),
            canAsk: request.canAsk,
            extraInstructions: request.extraInstructions,
            autoReview: { model: request.reviewerModel },
            pause,
            onEvent,
        });
        agent.history.push(...(previous?.history ?? request.earlier));
        // The same conversation with a new setup: the rules its files brought still apply
        if (previous) { agent.carryOver(previous); }
        // The most recently used threads keep their agent
        this.agents.delete(request.conversation);
        this.agents.set(request.conversation, agent);
        for (const oldest of [...this.agents.keys()].slice(0, Math.max(0, this.agents.size - KEPT_THREADS))) { this.forget(oldest); }
        return agent;
    }

    /**
     * A tool the extension runs itself, its result as the agent reads its own. A file change is said in the tool's own
     * words (a refusal, a string not found…), so the file decides: one left as it was is a change that did not happen.
     */
    private async hosted(host: LeanHost, request: LeanRequest, tool: ToolCall, signal: AbortSignal): Promise<string> {
        if (tool.type === 'run_terminal') { return cliCommandResult(tool.command, await host.tools!.run(tool, signal)); }
        if (tool.type !== 'write_file' && tool.type !== 'edit_file') { return host.tools!.run(tool, signal); }
        const file = path.resolve(request.cwd, tool.filepath);
        const before = textOf(file);
        const result = await host.tools!.run(tool, signal);
        const after = textOf(file);
        const unchangedOnPurpose = tool.type === 'write_file' && before === tool.content;
        return after === before && !unchangedOnPurpose ? `Tool error: the file was not changed. ${result}` : result;
    }

    private async askCommand(host: LeanHost, msgId: string, command: string): Promise<boolean> {
        if (host.approvals.allowAllCommands) { return true; }
        return host.approvals.askCommand(permId => ({ type: 'terminalPermissionRequest', id: msgId, permId, command, rules: [] }));
    }

    /** An edit or command, asked on the extension's own cards; an edit card can come back with the user's version. */
    private async review(host: LeanHost, request: LeanRequest, kind: 'write' | 'command', description: string, asked: ReviewRequest): Promise<ReviewAnswer> {
        if (kind === 'command') {
            const allowed = host.approvals.allowAllCommands;
            return { approved: await this.askCommand(host, request.msgId, asked.command ?? description), asked: !allowed };
        }
        const allowed = host.approvals.allowAllWrites;
        if (!asked.filepath) {
            // Several files at once: the summary is the card
            const answer = await host.approvals.askWrite({ id: request.msgId, filepath: 'several files', diff: description, editableContent: '' });
            return { approved: answer.granted, asked: !allowed };
        }
        const proposed = asked.proposed ?? '';
        const current = textOf(path.resolve(request.cwd, asked.filepath));
        const answer = await host.approvals.askWrite({ id: request.msgId, filepath: asked.filepath, diff: computeLineDiff(current, proposed), editableContent: proposed });
        return { approved: answer.granted, asked: !allowed, ...(answer.editedContent !== undefined && answer.editedContent !== proposed ? { content: answer.editedContent } : {}) };
    }
}

/** A request of the chat panel on the lean engine: what the provider knows of it. */
export interface LeanTurnRun {
    cwd: string;
    /** The chat thread. */
    thread: string;
    userContent: string | MessageContentPart[];
    contentParts?: MessageContentPart[];
    /** Set when the request was added to the history (its turn); the history then ends with it. */
    turnId?: string;
    msgId: string;
    model: string;
    apiKey: string;
    directApiKey: string;
    ollamaBaseUrl: string;
    customPrefix?: string;
    /** What the extension adds to the instructions: its MCP servers' tools, the project's skills. */
    sections?: string[];
    /** The tools the extension runs itself (hostedTools). */
    hostedTools: readonly string[];
    taskUsage: TaskUsage;
    passport: PassportRecorder;
    fileWritten(): void;
    /** The editor's documents with unsaved changes. */
    unsavedDocuments?(): Array<{ file: string; text: string }>;
    /** Seconds a command may run (codico.terminalTimeoutSeconds). */
    commandTimeoutSeconds: number;
    /** The most model requests (codico.maxIterations, 0 for no limit of its own). */
    maxSteps: number;
    signal: AbortSignal;
}

/**
 * Runs a chat panel request on the lean engine: shown in the panel, asked on its cards, counted for an evaluation,
 * its answer added to the thread's history. Returns the agent's conversation, tool calls included.
 */
export async function runLeanTurn(engine: LeanEngine, turn: TurnHost, run: LeanTurnRun): Promise<ChatMessage[] | null> {
    const text = typeof run.userContent === 'string' ? run.userContent
        : run.userContent.filter(p => p.type === 'text').map(p => (p as { type: 'text'; text: string }).text).join('\n');
    const images = (run.contentParts ?? []).flatMap(p => p.type === 'image_url' ? [(p as { type: 'image_url'; image_url: { url: string } }).image_url.url] : []);
    // The thread so far, for an agent that starts on it: what was asked and answered, without the request just added
    const earlier = threadConversation(run.turnId ? turn.history.slice(0, -1) : turn.history);
    try {
        const result = await engine.run({
            post: message => turn.post(message), approvals: turn.approvals, passport: () => run.passport, usage: run.taskUsage, unsavedDocuments: run.unsavedDocuments,
            // The extension's own tools: their cards, undo, open editors, terminal, hooks and change report
            tools: { names: run.hostedTools, run: async (tool, signal) => {
                await turn.dispatchTool(tool, run.msgId, signal);
                const result = turn.lastInlineResult ?? '';
                turn.lastInlineResult = undefined;
                return result;
            } },
            counted: {
                tool: event => { turn.evalToolCalls++; turn.evalTrace.push(event); },
                tokens: (prompt, completion) => { turn.evalPromptTokens += prompt; turn.evalCompletionTokens += completion; },
                fileWritten: () => run.fileWritten(),
                review: (step, problems) => { turn.evalTrace.push({ step, tool: 'review', target: `${problems} problem${problems === 1 ? '' : 's'}` }); },
            },
            takeSteer: () => { const text = turn.steer; turn.steer = ''; return text; },
        }, {
            conversation: run.thread, earlier, text, images, cwd: run.cwd, model: run.model, apiKey: run.apiKey, directApiKey: run.directApiKey,
            ollamaUrl: run.ollamaBaseUrl, effort: turn.thinkingEffort, msgId: run.msgId, signal: run.signal, canAsk: !turn.evaluationMode,
            extraInstructions: [run.customPrefix, ...(run.sections ?? [])].filter(Boolean).join('\n\n') || undefined, commandTimeoutSeconds: run.commandTimeoutSeconds, maxSteps: run.maxSteps,
        });
        turn.evalSteps = result.steps;
        if (result.answer.trim()) { turn.history.push({ role: 'assistant', content: result.answer }); }
        engine.leftAt(run.thread, turn.history);
        return result.history;
    } catch (error) {
        // Stopped or failed part way: the next request starts from the thread as it is then
        engine.forget(run.thread);
        if (!run.signal.aborted) { turn.post({ type: 'error', message: error instanceof Error ? error.message : String(error) }); }
        return null;
    }
}
