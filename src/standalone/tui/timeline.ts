/**
 * The conversation as a timeline (/timeline): each request with when it was sent, how long it took and
 * what it used, and under it each step with when it started and how long it ran, drawn as a bar along the
 * request's time, so the slow steps and those that ran together are seen at a glance. A step opens to its
 * output; a request can be gone back to (r).
 */
import { Paint, SYMBOLS, cutColumns, displayWidth, sanitize, stripAnsi, truncate } from './ansi';
import type { PagerContent, PagerRow } from './pager';
import type { Block } from './conversation';
import { duration } from './sidebar';

type You = Extract<Block, { kind: 'you' }>;
type Step = Extract<Block, { kind: 'step' }>;

/** A request and what came of it, in order. */
export interface Span { request?: You; parts: Block[]; start?: number; end?: number }

/** The blocks by request: what came before the first one is a span without a request. */
export function spans(blocks: readonly Block[]): Span[] {
    const found: Span[] = [];
    for (const block of blocks) {
        // A message typed while Codico worked belongs to the request it was typed during.
        if (block.kind === 'you' && (block.place !== undefined || !found.length || found[found.length - 1].parts.some(part => part.kind === 'codico'))) {
            found.push({ request: block, parts: [] });
            continue;
        }
        if (!found.length) { found.push({ parts: [] }); }
        found[found.length - 1].parts.push(block);
    }
    for (const span of found) {
        const times = [span.request?.at, ...span.parts.map(part => part.at)].filter((at): at is number => !!at);
        const ends = span.parts.map(part => part.kind === 'step' && part.at ? part.at + (part.seconds ?? 0) * 1000 : part.at).filter((at): at is number => !!at);
        span.start = times.length ? Math.min(...times) : undefined;
        span.end = ends.length || times.length ? Math.max(...ends, ...times) : undefined;
    }
    return found;
}

/** 75 → "1:15"; under an hour as minutes and seconds. */
export function clock(seconds: number): string {
    const whole = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(whole / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    const rest = String(whole % 60).padStart(2, '0');
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

const tokens = (count: number): string => count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Where a step ran within its request: a bar `width` cells wide. */
export function bar(start: number, seconds: number, from: number, to: number, width: number): { before: number; length: number } {
    const total = Math.max(1, to - from);
    const before = Math.min(width - 1, Math.max(0, Math.floor(((start - from) / total) * width)));
    const length = Math.max(1, Math.min(width - before, Math.round(((seconds * 1000) / total) * width)));
    return { before, length };
}

export interface TimelineOptions {
    paint: Paint;
    copy: (text: string) => void;
    /** Go back to before this request (r); undefined: it cannot be gone back to. */
    rewind?: (request: You) => string | undefined;
    /** For the time of day a request was sent (tests give their own). */
    time?: (at: number) => string;
}

export function timelineView(talk: { blocks: readonly Block[]; version: number }, options: TimelineOptions): PagerContent {
    const { paint: p } = options;
    const time = options.time ?? ((at: number) => new Date(at).toTimeString().slice(0, 5));
    const open = new Set<Block>();
    const folded = new Set<You>();
    /** Items by the block they stand for: requests and steps. */
    const numbers = new Map<Block, number>();
    const numberOf = (block: Block): number => { if (!numbers.has(block)) { numbers.set(block, numbers.size); } return numbers.get(block)!; };
    const chosen = (selected: number | undefined): Block | undefined => selected === undefined ? undefined : [...numbers].find(([, number]) => number === selected)?.[0];
    const spanOf = (block: Block): Span | undefined => spans(talk.blocks).find(span => span.request === block || span.parts.includes(block));

    return {
        version: () => talk.version,
        title: () => {
            const all = spans(talk.blocks);
            const requests = all.filter(span => span.request).length;
            const steps = talk.blocks.filter(block => block.kind === 'step').length;
            const busy = all.reduce((sum, span) => sum + (span.start && span.end ? span.end - span.start : 0), 0) / 1000;
            const used = all.reduce((sum, span) => sum + (span.request?.tokens ?? 0), 0);
            return `${p.accent('●')} ${p.bold('Timeline')} ${p.gray(`· ${plural(requests, 'request')} · ${plural(steps, 'step')}${busy ? ` · ${duration(busy)} of work` : ''}${used ? ` · ${tokens(used)} tokens` : ''}`)}`;
        },
        rows(width, selected): PagerRow[] {
            const rows: PagerRow[] = [];
            const barWidth = width >= 90 ? Math.min(40, width - 66) : width >= 72 ? 12 : 0;
            for (const span of spans(talk.blocks)) {
                if (rows.length) { rows.push({ text: '' }); }
                const request = span.request;
                if (request) {
                    const item = numberOf(request);
                    const facts = [request.at ? time(request.at) : '', span.start && span.end ? duration((span.end - span.start) / 1000) : '', request.tokens ? `${tokens(request.tokens)} tokens` : ''].filter(Boolean).join(' · ');
                    const here = item === selected;
                    const text = truncate(sanitize(request.text).replace(/\s+/g, ' ').trim(), Math.max(10, width - facts.length - 8));
                    const head = `${here ? p.accent(SYMBOLS.here) : ' '}${folded.has(request) ? SYMBOLS.folded : SYMBOLS.open} ${p.accent(SYMBOLS.prompt)} ${here ? p.bold(text) : text}`;
                    rows.push({ text: truncate(`${head}${facts ? p.gray(`  ${facts}`) : ''}`, width), item, section: true });
                    if (folded.has(request)) { continue; }
                }
                const from = span.start ?? 0;
                const to = span.end ?? from;
                const offset = (at: number | undefined): string => at && span.start ? clock((at - span.start) / 1000).padStart(5) : '    ·';
                for (const part of span.parts) {
                    if (part.kind === 'codico') {
                        const first = sanitize(part.text).split('\n').find(line => line.trim()) ?? '';
                        rows.push({ text: truncate(`   ${p.gray(offset(part.at))}  ${p.gray('answered:')} ${first.trim()}`, width) });
                        continue;
                    }
                    if (part.kind === 'note') {
                        const [first, ...rest] = sanitize(part.text).split('\n');
                        rows.push({ text: truncate(`   ${p.gray(offset(part.at))}  ${(part.warn ? p.yellow : p.gray)(`${SYMBOLS.branch} ${first}`)}`, width) });
                        for (const line of rest) { rows.push({ text: truncate(`            ${p.gray(line)}`, width) }); }
                        continue;
                    }
                    if (part.kind === 'you') {
                        rows.push({ text: truncate(`   ${p.gray(offset(part.at))}  ${p.accent('↳')} ${p.gray('you said:')} ${sanitize(part.text).replace(/\s+/g, ' ')}`, width) });
                        continue;
                    }
                    const item = numberOf(part);
                    const here = item === selected;
                    const mark = part.running ? p.accent('…') : part.failed ? p.red(SYMBOLS.cross) : p.green(SYMBOLS.check);
                    const took = part.running ? 'running' : part.seconds !== undefined ? duration(part.seconds) : '';
                    const title = sanitize(part.title);
                    const room = Math.max(12, width - 18 - (barWidth ? barWidth + 2 : 0) - took.length);
                    const label = truncate(`${title}${part.summary && part.summary !== 'running' ? `  ${part.summary}` : ''}`, room);
                    const named = here ? p.bold(label) : label;
                    let drawn = '';
                    if (barWidth && part.at && span.start) {
                        const { before, length } = bar(part.at, part.running ? (Date.now() - part.at) / 1000 : part.seconds ?? 0, from, Math.max(to, part.at + 1), barWidth);
                        const colour = part.failed ? p.red : part.running ? p.accent : p.cyan;
                        drawn = '  ' + p.gray('▕') + ' '.repeat(before) + colour('█'.repeat(length)) + ' '.repeat(barWidth - before - length) + p.gray('▏');
                    }
                    const left = `${here ? p.accent(SYMBOLS.here) : ' '}${open.has(part) ? SYMBOLS.open : SYMBOLS.folded}${p.gray(offset(part.at))}  ${mark} ${named}`;
                    const pad = Math.max(1, width - visible(left) - took.length - visible(drawn));
                    rows.push({ text: truncate(left + ' '.repeat(pad) + p.gray(took) + drawn, width), item });
                    if (open.has(part)) {
                        const colourLine = (line: string): string => !part.diff ? p.gray(line) : line.startsWith('+') ? p.green(line) : line.startsWith('-') ? p.red(line) : line.startsWith('@@') ? p.cyan(line) : p.gray(line);
                        for (const line of (sanitize(part.output) || '(no output)').replace(/\n+$/, '').split('\n')) {
                            for (const piece of cutColumns(line.replace(/\t/g, '    '), width - 12)) { rows.push({ text: '            ' + colourLine(piece) }); }
                        }
                    }
                }
            }
            if (!rows.length) { rows.push({ text: p.gray('  Nothing has happened yet in this conversation.') }); }
            return rows;
        },
        hints: () => ['tab steps', 'enter opens one', ...(options.rewind ? ['r goes back to it'] : []), 'c copies', 'a opens all'],
        key(text, key, selected) {
            const block = chosen(selected);
            if (key.name === 'return' || key.name === 'enter') {
                if (!block) { return { notice: 'tab goes to a request or a step, enter opens it' }; }
                if (block.kind === 'you') { if (!folded.delete(block)) { folded.add(block); } return 'changed'; }
                if (!open.delete(block)) { open.add(block); }
                return 'changed';
            }
            if (text === 'a' && !key.ctrl && !key.meta) {
                const steps = talk.blocks.filter((item): item is Step => item.kind === 'step');
                if (steps.some(step => !open.has(step))) { steps.forEach(step => open.add(step)); } else { open.clear(); }
                folded.clear();
                return 'changed';
            }
            if (text === 'c' && !key.ctrl && !key.meta) {
                if (block?.kind !== 'step') { return { notice: 'tab goes to a step: c copies its output' }; }
                options.copy(block.output);
                return { notice: 'copied the output of this step' };
            }
            if (text === 'r' && !key.ctrl && !key.meta && options.rewind) {
                const request = block?.kind === 'you' ? block : block ? spanOf(block)?.request : undefined;
                if (!request) { return { notice: 'tab goes to a request: r goes back to before it' }; }
                const refused = options.rewind(request);
                return refused ? { notice: refused } : 'close';
            }
            return undefined;
        },
        searching(query) {
            for (const block of talk.blocks) { if (block.kind === 'step' && block.output.toLowerCase().includes(query)) { open.add(block); } }
        },
    };
}

/** The columns a styled text takes (its escape sequences take none). */
const visible = (text: string): number => displayWidth(stripAnsi(text));
