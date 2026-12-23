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
import { TaskUsage } from './taskUsage';

/**
 * The lean engine (`codico.agentEngine: lean`): a request runs on the CLI's agent loop (StandaloneAgent),
 * with its review of each change on, instead of the extension's own loop. On Codico's coding eval the CLI
 * with its review solved as many tasks as the extension with about two thirds of its tokens and time.
 *
 * The extension keeps what is its own: the model and its keys, the approval cards, the chat panel, the
 * change report and the evaluation counters. The agent keeps its conversation for the chat thread, so a
 * follow-up goes on from where it ended.
 */

/** Words the agent shows while it works between replies; any other `thinking` event is the model's reasoning. */
const STATUS_WORDS = new Set(['Thinking', 'Continuing', 'Verifying', 'Reviewing', 'Compacting']);

/** What the engine needs from the panel's provider. */
export interface LeanHost {
    post(message: ExtensionMessage): void;
    approvals: Approvals;
    passport(): PassportRecorder;
    usage: TaskUsage;
    /**
     * File changes made by the extension's own file tools (their approval card, undo, open editors and change report):
     * gives the result text. Not given: the agent writes the files itself, and this engine asks and reports for it.
     */
    fileTool?(tool: ToolCall, signal: AbortSignal): Promise<string>;
    /** The editor's documents with unsaved changes: the agent reads them as the editor has them. */
    unsavedDocuments?(): Array<{ file: string; text: string }>;
    /** The evaluation counters: a tool call (by its step), a request's tokens, a file written. */
    counted?: { tool(event: EvaluationToolTraceEvent): void; tokens(prompt: number, completion: number): void; fileWritten(): void };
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

    /** A thread was cleared or deleted: its agent goes with it. */
    forget(conversation?: string): void {
        if (conversation === undefined) { this.agents.clear(); } else { this.agents.delete(conversation); }
    }

    async run(host: LeanHost, request: LeanRequest): Promise<LeanResult> {
        const { msgId } = request;
        // What the reply shows so far, so the complete text of a reply adds only what was not streamed
        let streamed = '';
        let answer = '';
        let step = 0;
        // Each file's content when a change to it started, for the change report
        const before = new Map<string, string>();
        const started = new Map<string, StandaloneEvent>();
        const hostedFile = (tool?: string): boolean => !!host.fileTool && (tool === 'write_file' || tool === 'edit_file');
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
                    return;
                }
                case 'toolStart': {
                    const tool = event.tool ?? 'tool';
                    if (event.callId) { started.set(event.callId, event); }
                    host.counted?.tool({ step: Math.max(1, step), tool, target: (event.text ?? '').slice(0, 200) });
                    host.post({ type: 'activity', text: null });
                    if (hostedFile(tool)) { return; }
                    if ((tool === 'write_file' || tool === 'edit_file') && event.text) { before.set(event.text, textOf(path.resolve(request.cwd, event.text))); }
                    host.post({ type: 'toolStart', id: msgId, tool, label: event.text || tool });
                    return;
                }
                case 'toolResult': {
                    const tool = event.tool ?? 'tool';
                    if (hostedFile(tool)) { return; }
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
                    return;
                }
                case 'compacted':
                case 'model':
                    if (event.text) { host.post({ type: 'appendContent', id: msgId, text: `\n\n> ${event.text}\n\n` }); }
                    return;
                default:
                    return;
            }
        };

        const agent = this.agentFor(host, request, onEvent);
        try {
            const reply = await agent.run(request.text, request.signal, request.images ?? []);
            return { answer: answer || reply, steps: agent.lastSteps, history: agent.history };
        } finally {
            host.post({ type: 'activity', text: null });
        }
    }

    /** The thread's agent, set up for this request (its model, effort and panel may have changed since the last). */
    private agentFor(host: LeanHost, request: LeanRequest, onEvent: (event: StandaloneEvent) => void): StandaloneAgent {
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
            fileTools: host.fileTool ? (tool, signal) => this.hostedFile(host, request, tool, signal) : undefined,
            unsaved: host.unsavedDocuments ? file => unsavedText(host.unsavedDocuments!(), file) : undefined,
            maxSteps: 100,
            commandTimeoutSeconds: request.commandTimeoutSeconds,
            project: new ProjectContext(request.cwd),
            canAsk: request.canAsk,
            extraInstructions: request.extraInstructions,
            autoReview: { model: request.reviewerModel },
            onEvent,
        });
        agent.history.push(...(previous?.history ?? request.earlier));
        // The same conversation with a new setup: the rules its files brought still apply
        if (previous) { agent.carryOver(previous); }
        this.agents.set(request.conversation, agent);
        return agent;
    }

    /**
     * A file change made by the extension's own tools. They say whether it happened in words of their own (a refusal, a
     * string not found…), so the file decides: one left as it was is a change that did not happen, for the agent.
     */
    private async hostedFile(host: LeanHost, request: LeanRequest, tool: ToolCall, signal: AbortSignal): Promise<string> {
        const file = path.resolve(request.cwd, (tool as { filepath: string }).filepath);
        const before = textOf(file);
        const result = await host.fileTool!(tool, signal);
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
    taskUsage: TaskUsage;
    passport: PassportRecorder;
    fileWritten(): void;
    /** The editor's documents with unsaved changes. */
    unsavedDocuments?(): Array<{ file: string; text: string }>;
    /** Seconds a command may run (codico.terminalTimeoutSeconds). */
    commandTimeoutSeconds: number;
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
    // The thread so far, for an agent that starts on it: what was said, without the request just added
    const earlier = (run.turnId ? turn.history.slice(0, -1) : turn.history).filter(m => m.role === 'user' || m.role === 'assistant');
    try {
        const result = await engine.run({
            post: message => turn.post(message), approvals: turn.approvals, passport: () => run.passport, usage: run.taskUsage, unsavedDocuments: run.unsavedDocuments,
            // File changes through the extension's own tools: their card, undo, open editors, hooks and change report
            fileTool: async (tool, signal) => {
                await turn.dispatchTool(tool, run.msgId, signal);
                const result = turn.lastInlineResult ?? '';
                turn.lastInlineResult = undefined;
                return result;
            },
            counted: {
                tool: event => { turn.evalToolCalls++; turn.evalTrace.push(event); },
                tokens: (prompt, completion) => { turn.evalPromptTokens += prompt; turn.evalCompletionTokens += completion; },
                fileWritten: () => run.fileWritten(),
            },
        }, {
            conversation: run.thread, earlier, text, images, cwd: run.cwd, model: run.model, apiKey: run.apiKey, directApiKey: run.directApiKey,
            ollamaUrl: run.ollamaBaseUrl, effort: turn.thinkingEffort, msgId: run.msgId, signal: run.signal, canAsk: !turn.evaluationMode,
            extraInstructions: run.customPrefix, commandTimeoutSeconds: run.commandTimeoutSeconds,
        });
        turn.evalSteps = result.steps;
        if (result.answer.trim()) { turn.history.push({ role: 'assistant', content: result.answer }); }
        return result.history;
    } catch (error) {
        if (!run.signal.aborted) { turn.post({ type: 'error', message: error instanceof Error ? error.message : String(error) }); }
        return null;
    }
}
