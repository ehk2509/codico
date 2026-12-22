/**
 * The conversation as blocks: what was asked, what was answered, each step with its whole output. The
 * transcript above the box is text that scrolls away; this is what the full-screen view (ctrl+f, ctrl+o)
 * shows, searches and folds, and what /copy copies from.
 */
import { questionsAsText } from '../../clarify';
import { Paint, SYMBOLS, cutColumns, sanitize, truncate, wrapStyled } from './ansi';
import { MarkdownStream } from './markdown';
import type { PagerContent, PagerRow } from './pager';
import { summarizeResult, toolLabel } from './renderer';
import type { StandaloneEvent } from '../agent';
import type { TimelineEntry } from '../sessions';

export type Block =
    /**
     * `place`: how many messages the model's history had before it (the request /rewind goes back to).
     * `at`: when it was sent; `tokens`: what the request used.
     */
    | { kind: 'you'; text: string; place?: number; at?: number; tokens?: number }
    | { kind: 'codico'; text: string; at?: number }
    /** `at` and `seconds`: when it started, and how long it took. `tool`: the tool's name. */
    | { kind: 'step'; title: string; summary: string; output: string; diff: boolean; failed: boolean; running?: boolean; at?: number; seconds?: number; tool?: string }
    /** What happened beside the steps: a review, a check that passed, another model taking over. */
    | { kind: 'note'; text: string; at?: number; warn?: boolean };

const MAX_BLOCKS = 3000;
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

export class Conversation {
    readonly blocks: Block[] = [];
    /** Grows with each change, for a view that is open meanwhile. */
    version = 0;

    /** A block was changed in place (a step that runs). */
    touch(): void { this.version++; }

    add(block: Block): Block {
        this.version++;
        this.blocks.push(block);
        if (this.blocks.length > MAX_BLOCKS) { this.blocks.splice(0, this.blocks.length - MAX_BLOCKS); }
        return block;
    }

    clear(): void { this.version++; this.blocks.length = 0; }

    /** Forget the request that starts at this place of the history, and what came after it. */
    cutAt(place: number): void {
        const at = this.blocks.findIndex(block => block.kind === 'you' && block.place !== undefined && block.place >= place);
        if (at >= 0) { this.version++; this.blocks.splice(at); }
    }

    /** The history was summarised: the requests so far have no place in it any more. */
    forgetPlaces(): void { for (const block of this.blocks) { if (block.kind === 'you') { block.place = undefined; } } }

    /** The latest answer, as the model wrote it. */
    get lastAnswer(): string | undefined {
        for (let i = this.blocks.length - 1; i >= 0; i--) { const block = this.blocks[i]; if (block.kind === 'codico') { return block.text; } }
        return undefined;
    }
}

type Step = Extract<Block, { kind: 'step' }>;

/** Writes what an agent says and does into a conversation, as blocks. */
export class Recorder {
    private readonly running = new Map<string, Step>();

    constructor(private readonly talk: Conversation) { }

    take(e: StandaloneEvent): void {
        if (e.type === 'text') { if (e.text && !/^Stopped after \d+ model requests/.test(e.text)) { this.talk.add({ kind: 'codico', text: e.text, at: Date.now() }); } return; }
        if (e.type === 'usage') {
            const request = [...this.talk.blocks].reverse().find((block): block is Extract<Block, { kind: 'you' }> => block.kind === 'you');
            if (request) { request.tokens = (request.tokens ?? 0) + (e.promptTokens ?? 0) + (e.completionTokens ?? 0); this.talk.touch(); }
            return;
        }
        const note = noteOf(e);
        if (note) { this.talk.add({ kind: 'note', at: Date.now(), ...note }); return; }
        if (e.type === 'toolStart') {
            const argument = sanitize(e.text ?? '').replace(/\s+/g, ' ').trim();
            const step: Step = { kind: 'step', title: toolLabel(e.tool ?? 'tool') + (argument ? `(${truncate(argument, 100)})` : ''), summary: 'running', output: '', diff: false, failed: false, running: true, at: Date.now(), tool: e.tool };
            this.talk.add(step);
            this.running.set(e.callId ?? '', step);
            return;
        }
        const step = this.running.get(e.callId ?? '');
        if (!step || (e.type !== 'toolOutput' && e.type !== 'toolResult')) { return; }
        if (e.type === 'toolOutput') { step.output = (step.output + (e.text ?? '')).slice(-100_000); this.talk.touch(); return; }
        const ok = e.ok !== false;
        const { summary, quiet } = summarizeResult(e.tool ?? '', e.text ?? '', ok);
        const cut = e.diff?.lines ? e.diff.lines - e.diff.text.split('\n').length : 0;
        Object.assign(step, { failed: !ok && !quiet, diff: !!e.diff, summary: e.diff ? `+${e.diff.added} −${e.diff.removed}` : summary,
            output: e.diff ? e.diff.text + (cut > 0 ? `\n… ${cut} more lines: /diff last shows all of them` : '') : e.text ?? '' });
        this.end(step);
        this.running.delete(e.callId ?? '');
    }

    /** The turn is over: a step that has no result was stopped. */
    close(): void {
        for (const step of this.running.values()) { step.summary = 'stopped'; this.end(step); }
        this.running.clear();
    }

    private end(step: Step): void {
        step.running = false;
        step.seconds = (Date.now() - (step.at ?? Date.now())) / 1000;
        this.talk.touch();
    }
}

/** A review, a check that passed or another model, as a line of the conversation. */
function noteOf(e: StandaloneEvent): { text: string; warn?: boolean } | undefined {
    if (e.type === 'review') {
        const found = e.findings ?? [];
        const text = e.ok === false ? e.text ?? 'The review could not be done'
            : !found.length ? 'Review: no problems found' : `Review: ${plural(found.length, 'problem')}${e.final ? ' left' : ''}\n${found.map(item => `- ${item}`).join('\n')}`;
        return { text, warn: e.ok === false || found.length > 0 };
    }
    if (e.type === 'verification' && e.ok && e.text) { return { text: e.text }; }
    if (e.type === 'model') { return { text: `${e.argument ?? 'The model'} is ${e.tool ?? 'failing'}: going on with ${e.text ?? 'another model'}`, warn: true }; }
    return undefined;
}

/** The parts of a conversation as they are saved with it: the latest ones, long texts cut. */
export function savedTimeline(blocks: readonly Block[], most = 600): TimelineEntry[] {
    const cut = (text: string, max: number): string => text.length > max ? text.slice(0, max) + `\n… ${text.length - max} more characters` : text;
    return blocks.slice(-most).flatMap((block): TimelineEntry[] => {
        const at = block.at ?? 0;
        switch (block.kind) {
            case 'you': return [{ kind: 'you', text: cut(block.text, 4000), at, ...(block.place !== undefined ? { place: block.place } : {}), ...(block.tokens ? { tokens: block.tokens } : {}) }];
            case 'codico': return [{ kind: 'codico', text: cut(block.text, 20_000), at }];
            case 'note': return [{ kind: 'note', text: cut(block.text, 2000), at, ...(block.warn ? { warn: true } : {}) }];
            case 'step': return block.running ? [] : [{ kind: 'step', title: block.title, summary: block.summary, output: cut(block.output, 3000), diff: block.diff, failed: block.failed, at, seconds: block.seconds ?? 0, ...(block.tool ? { tool: block.tool } : {}) }];
        }
    });
}

/** Saved parts as blocks again (`at` 0: not known, as in a conversation saved before they were kept). */
export function restoredBlocks(entries: readonly TimelineEntry[]): Block[] {
    return entries.map((entry): Block => {
        const at = entry.at || undefined;
        switch (entry.kind) {
            case 'you': return { kind: 'you', text: entry.text, at, place: entry.place, tokens: entry.tokens };
            case 'codico': return { kind: 'codico', text: entry.text, at };
            case 'note': return { kind: 'note', text: entry.text, at, warn: entry.warn };
            case 'step': return { kind: 'step', title: entry.title, summary: entry.summary, output: entry.output, diff: entry.diff, failed: entry.failed, at, seconds: entry.seconds, tool: entry.tool };
        }
    });
}

/** The code blocks of a markdown text, without their fences. */
export function codeBlocks(markdown: string): { lang: string; code: string }[] {
    return [...markdown.matchAll(/^[ \t]*(```+|~~~+)[ \t]*([\w.+#-]*)[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm)].map(match => ({ lang: match[2], code: match[3].replace(/\n$/, '') }));
}

export interface ConversationViewOptions {
    paint: Paint;
    toolNames: ReadonlySet<string>;
    copy: (text: string) => void;
}

/** The blocks for the pager: answers rendered, steps folded to one line until they are opened. `show` opens one and gives its item. */
export function conversationView(talk: Pick<Conversation, 'blocks' | 'version'>, options: ConversationViewOptions): PagerContent & { show(step: Step): number } {
    const { paint: p, toolNames } = options;
    const open = new Set<Block>();
    /** Steps by number: their place changes while the conversation goes on. */
    const numbers = new Map<Block, number>();
    const numberOf = (step: Step): number => { if (!numbers.has(step)) { numbers.set(step, numbers.size); } return numbers.get(step)!; };
    const steps = (): Step[] => talk.blocks.filter((block): block is Step => block.kind === 'step');
    const chosen = (selected: number | undefined): Step | undefined => selected === undefined ? undefined : steps().find(step => numbers.get(step) === selected);
    /** Rendered answers: they only change with the width. */
    const rendered = new Map<Block, { width: number; rows: string[] }>();
    const colour = (line: string): string => line.startsWith('@@') ? p.cyan(line) : line.startsWith('+') ? p.green(line) : line.startsWith('-') ? p.red(line) : p.gray(line);

    const answer = (block: Extract<Block, { kind: 'codico' }>, width: number): string[] => {
        const known = rendered.get(block);
        if (known?.width === width) { return known.rows; }
        let text = '';
        const markdown = new MarkdownStream(p, () => width, piece => { text += piece; }, toolNames);
        markdown.push(block.text);
        markdown.end();
        const rows = text.replace(/\n$/, '').split('\n').flatMap(line => wrapStyled(line, width));
        rendered.set(block, { width, rows });
        return rows;
    };

    return {
        show(step) { open.add(step); return numberOf(step); },
        version: () => talk.version,
        title: () => `${p.accent('●')} ${p.bold('Conversation')} ${p.gray(`· ${plural(talk.blocks.filter(b => b.kind === 'you').length, 'request')} · ${plural(steps().length, 'step')}`)}`,
        rows(width, selected): PagerRow[] {
            const rows: PagerRow[] = [];
            talk.blocks.forEach((block, i) => {
                const before = talk.blocks[i - 1];
                if (rows.length && (block.kind !== 'step' || before?.kind !== 'step')) { rows.push({ text: '' }); }
                if (block.kind === 'you') {
                    sanitize(block.text).split('\n').flatMap(line => cutColumns(line.replace(/\t/g, '    '), width - 2))
                        .forEach((line, j) => rows.push({ text: `${p.accent(j ? '│' : SYMBOLS.prompt)} ${p.bold(line)}`, section: j === 0 }));
                    return;
                }
                if (block.kind === 'codico') { for (const text of answer(block, width)) { rows.push({ text }); } return; }
                if (block.kind === 'note') {
                    sanitize(block.text).split('\n').flatMap(line => cutColumns(line, width - 5))
                        .forEach((line, j) => rows.push({ text: `  ${p.gray(j ? ' ' : SYMBOLS.branch)}  ${(block.warn ? p.yellow : p.gray)(line)}` }));
                    return;
                }
                const isOpen = open.has(block);
                const item = numberOf(block);
                const mark = block.running ? p.accent('…') : block.failed ? p.red(SYMBOLS.cross) : p.green(SYMBOLS.check);
                const head = `${item === selected ? p.accent(SYMBOLS.here) : ' '}${isOpen ? SYMBOLS.open : SYMBOLS.folded} ${mark} ${block.title}`;
                rows.push({ text: truncate(`${item === selected ? p.bold(head) : head}${p.gray(`  ${block.summary}`)}`, width), item });
                if (!isOpen) { return; }
                for (const line of (sanitize(block.output) || (block.running ? '(no output yet)' : '(no output)')).replace(/\n+$/, '').split('\n')) {
                    for (const part of cutColumns(line.replace(/\t/g, '    '), width - 5)) { rows.push({ text: '     ' + (block.diff ? colour(part) : p.gray(part)) }); }
                }
            });
            return rows;
        },
        hints: () => [...(steps().length ? ['tab steps', 'enter opens one'] : []), '←→ messages', 'c copies', ...(steps().length > 1 ? ['a opens all'] : [])],
        key(text, key, selected) {
            const step = chosen(selected);
            if ((key.name === 'return' || key.name === 'enter') && steps().length) {
                if (!step) { return { notice: 'tab goes to a step, enter opens it' }; }
                if (!open.delete(step)) { open.add(step); }
                return 'changed';
            }
            if (text === 'a' && !key.ctrl && !key.meta) {
                const all = steps();
                if (all.some(item => !open.has(item))) { all.forEach(item => open.add(item)); } else { open.clear(); }
                return 'changed';
            }
            if (text === 'c' && !key.ctrl && !key.meta) {
                const last = [...talk.blocks].reverse().find(b => b.kind === 'codico');
                const wanted = step ? step.output : last?.kind === 'codico' ? questionsAsText(last.text) : undefined;
                if (!wanted) { return { notice: 'nothing to copy yet' }; }
                void options.copy(wanted);
                return { notice: step ? 'copied the output of this step' : 'copied the latest answer (tab chooses a step instead)' };
            }
            return undefined;
        },
        searching(query) {
            // A step that holds the text is opened, or the match could not be seen.
            for (const step of steps()) { if (step.output.toLowerCase().includes(query)) { open.add(step); } }
        },
    };
}
