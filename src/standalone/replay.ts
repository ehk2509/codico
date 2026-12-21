/**
 * An earlier conversation, printed again when it is continued: what was asked, what was answered and
 * what was done, in the form the transcript had. Results are left out (codico history show has it all).
 */
import type { ChatMessage } from '../openRouterClient';
import { isUserRequest, messageText, userRequestText } from '../historyCompaction';
import { nativeToolCallToToolCall } from '../nativeTools';
import { writtenToolCalls } from '../xmlToolCalls';
import type { ToolCall } from '../toolParser';
import { toolArgument } from './agent';
import type { RequestMark } from './sessions';
import { Paint, SYMBOLS, hyperlink, sanitize, truncate } from './tui/ansi';
import { MarkdownStream } from './tui/markdown';
import { PATH_TOOLS, toolLabel } from './tui/renderer';

export type ReplayItem = { kind: 'you'; text: string; place: number } | { kind: 'codico'; text: string }
    /** `output`: its result, when the history has it apart. */
    | { kind: 'tool'; tool: string; argument: string; output?: string };

/** What a conversation holds, as a person saw it. `marks` give what was typed where Codico added to it. */
export function replayItems(history: ChatMessage[], marks: RequestMark[] = []): ReplayItem[] {
    const typed = new Map(marks.filter(mark => mark.history !== undefined).map(mark => [mark.history!, mark.typed ?? mark.label]));
    const items: ReplayItem[] = [];
    const results = new Map(history.filter(message => message.role === 'tool').map(message => [(message as { toolCallId?: string }).toolCallId, messageText(message)]));
    const tool = (call: ToolCall | string | null, id?: string): void => {
        if (call && typeof call !== 'string') { items.push({ kind: 'tool', tool: call.type, argument: toolArgument(call), output: id === undefined ? undefined : results.get(id) }); }
    };
    history.forEach((message, index) => {
        if (message.role === 'user') {
            const known = typed.get(index);
            const text = known ?? (isUserRequest(message) ? userRequestText(message, 2000).split(/\n\n\[(?:Piped input|Attached by the user)/)[0] : '');
            // Codico's own notes to the model ([The user ran a command…], [Tool Results]) are not what the person said.
            if (text.trim() && (known !== undefined || !text.startsWith('['))) { items.push({ kind: 'you', text: text.trim(), place: index }); }
            return;
        }
        if (message.role !== 'assistant') { return; }
        const text = messageText(message);
        const written = writtenToolCalls(text, 0, true);
        const said = written.reduceRight((value, item) => value.slice(0, item.start) + value.slice(item.end), text).trim();
        if (said && !/^\[(?:No answer|Interrupted by the user|This request failed|Reply cut off)/.test(said)) { items.push({ kind: 'codico', text: said }); }
        for (const call of (message as { nativeToolCalls?: { id?: string; name: string; arguments?: Record<string, unknown> }[] }).nativeToolCalls ?? []) {
            tool(nativeToolCallToToolCall(call as Parameters<typeof nativeToolCallToToolCall>[0]), call.id);
        }
        for (const { tool: call } of written) { tool(call); }
    });
    return items;
}

export interface ReplayOptions {
    paint: Paint;
    width: number;
    toolNames: ReadonlySet<string>;
    link?: (file: string) => string | undefined;
    /** The latest requests shown; the ones before are counted. */
    requests?: number;
    /** Where the rest can be read. */
    more?: string;
}

/** Lines of one message or one run of steps shown before the rest is counted. */
const MAX_TYPED_LINES = 6;
const MAX_STEPS = 5;

/** The conversation as text for the transcript, the latest requests of it. */
export function replayText(items: ReplayItem[], options: ReplayOptions): string {
    const { paint: p, width, toolNames, requests = 8 } = options;
    const starts = items.flatMap((item, i) => item.kind === 'you' ? [i] : []);
    const first = starts.length > requests ? starts[starts.length - requests] : 0;
    const out: string[] = [];
    if (first > 0) {
        const earlier = starts.length - requests;
        out.push(p.gray(`  … ${earlier} earlier request${earlier === 1 ? '' : 's'}${options.more ? `: ${options.more}` : ''}`) + '\n');
    }
    const shown = items.slice(first);
    for (let i = 0; i < shown.length; i++) {
        const item = shown[i];
        if (item.kind === 'you') {
            const lines = sanitize(item.text).split('\n');
            const rest = lines.length - MAX_TYPED_LINES;
            out.push(`${p.accent(SYMBOLS.prompt)} ${lines.slice(0, MAX_TYPED_LINES).join('\n  ')}\n${rest > 0 ? p.gray(`  … ${rest} more line${rest === 1 ? '' : 's'}`) + '\n' : ''}`);
        } else if (item.kind === 'codico') {
            const markdown = new MarkdownStream(p, () => width, text => { out.push(text); }, toolNames);
            out.push('\n');
            markdown.push(item.text);
            markdown.end();
            out.push('\n');
        } else {
            const run = shown.slice(i).findIndex(next => next.kind !== 'tool');
            const steps = shown.slice(i, run < 0 ? undefined : i + run) as Extract<ReplayItem, { kind: 'tool' }>[];
            for (const step of steps.slice(0, MAX_STEPS)) {
                const argument = truncate(sanitize(step.argument).replace(/\s+/g, ' ').trim(), width - 20);
                const name = PATH_TOOLS.has(step.tool) ? hyperlink(argument, options.link?.(step.argument)) : argument;
                out.push(`${p.gray(SYMBOLS.dot)} ${toolLabel(step.tool)}${argument ? p.gray('(') + name + p.gray(')') : ''}\n`);
            }
            if (steps.length > MAX_STEPS) { out.push(p.gray(`  … ${steps.length - MAX_STEPS} more steps`) + '\n'); }
            i += steps.length - 1;
        }
    }
    return out.join('');
}
