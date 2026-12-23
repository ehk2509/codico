/**
 * Streaming, line-based Markdown renderer for the terminal. Text arrives in arbitrary chunks; each
 * completed line is rendered immediately so answers appear live. Tool calls the model writes as text
 * (fenced ```tool blocks or Qwen-style XML) are hidden, since Codico shows them as tool events instead.
 */
import { Paint, displayWidth, sanitize, truncate, SYMBOLS } from './ansi';
import { lastQuestion, questionsAsText } from '../../clarify';
import { renderDiagram } from './diagram';

const KEYWORDS = new Set(('abstract as async await break case catch class const continue def default del do elif else enum ' +
    'export extends false finally fn for from func function go if impl implements import in instanceof interface let ' +
    'match mod mut new nil none null package pass private protected pub public raise readonly return self static ' +
    'struct super switch this throw throws true try type typeof undefined use var void while with yield').split(' '));

/** Small, language-agnostic highlighter: comments, strings, numbers and common keywords. */
export function highlightCode(line: string, paint: Paint): string {
    if (!paint.enabled) { return line; }
    const comment = /^(\s*)(\/\/.*|#(?![!\[]).*|--\s.*)$/.exec(line);
    if (comment) { return comment[1] + paint.gray(comment[2]); }
    return line.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\/\/.*$)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g,
        (match, str: string, trailing: string, num: string, word: string) => {
            if (str) { return paint.green(str); }
            if (trailing) { return paint.gray(trailing); }
            if (num) { return paint.yellow(num); }
            if (word && KEYWORDS.has(word)) { return paint.magenta(word); }
            return match;
        });
}

export function renderInline(text: string, paint: Paint): string {
    if (!paint.enabled) { return text.replace(/\*\*([^*]+)\*\*|__([^_\s][^_]*)__/g, (_, a?: string, b?: string) => a ?? b ?? ''); }
    const codeSpans: string[] = [];
    let out = text.replace(/`([^`]+)`/g, (_, code: string) => { codeSpans.push(paint.cyan(code)); return `\u0000${codeSpans.length - 1}\u0000`; });
    out = out
        .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a?: string, b?: string) => paint.bold(a ?? b ?? ''))
        .replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=[\s).,:;!?]|$)/g, (_, pre: string, body: string) => pre + paint.italic(body))
        .replace(/~~([^~]+)~~/g, (_, body: string) => paint.dim(body))
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => paint.underline(label) + paint.gray(` (${url})`));
    // eslint-disable-next-line no-control-regex
    return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codeSpans[Number(i)]);
}

/** Cut a line into pieces of at most `width` columns (code, where words must not be rejoined). */
export function hardWrap(line: string, width: number): string[] {
    if (displayWidth(line) <= width) { return [line]; }
    const parts: string[] = [];
    let current = '';
    for (const char of line) {
        if (displayWidth(current + char) > width) { parts.push(current); current = ''; }
        current += char;
    }
    if (current) { parts.push(current); }
    return parts;
}

/** Wrap plain words to a width, keeping a hanging indent for continuation lines. */
export function wrap(text: string, width: number, indent = ''): string[] {
    if (width < 20 || displayWidth(text) <= width) { return [text]; }
    const words = text.split(/(\s+)/);
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
        if (current && displayWidth(current + word) > width && word.trim()) {
            lines.push(current.trimEnd());
            current = indent + word;
        } else { current += word; }
    }
    if (current.trim()) { lines.push(current.trimEnd()); }
    return lines;
}

export class MarkdownStream {
    private pending = '';
    /** An open code block; a mermaid diagram keeps its lines until it closes, to be drawn whole. */
    private code: { lang: string; diagram?: string[] } | undefined;
    private hidden: { close: RegExp } | undefined;
    private blankRun = 0;
    /** The lines of a question the model asks (a <clarify> block), until it ends. */
    private question: string[] | undefined;
    /** Table rows waiting for the end of their table. */
    private readonly table: string[] = [];
    /** Rendered something visible since construction (or the last reset). */
    wrote = false;
    /** The last line written was blank. */
    get endsBlank(): boolean { return this.blankRun > 0; }

    /** `optionsShown`: whether to list the answers of a question (not when a menu offers them right after). */
    constructor(private readonly paint: Paint, private readonly width: () => number,
        private readonly write: (text: string) => void, private readonly toolNames: ReadonlySet<string> = new Set(),
        private readonly optionsShown: () => boolean = () => true) { }

    push(delta: string): void {
        this.pending += delta.replace(/\r\n/g, '\n');
        let newline: number;
        while ((newline = this.pending.indexOf('\n')) >= 0) {
            const line = this.pending.slice(0, newline);
            this.pending = this.pending.slice(newline + 1);
            this.line(line);
        }
    }

    /** Render a trailing partial line and close any open block. */
    end(): void {
        if (this.pending) { this.line(this.pending); this.pending = ''; }
        if (this.table.length) { this.flushTable(); }
        if (this.code) { this.closeCode(); }
        if (this.question) { this.flushQuestion(); }
        this.hidden = undefined;
    }

    /** The end of a code block: a diagram is drawn now, or shown as its code when it cannot be. */
    private closeCode(): void {
        const p = this.paint;
        const source = this.code?.diagram;
        this.code = undefined;
        if (source) {
            const drawn = renderDiagram(source.join('\n'), Math.max(20, this.width() - 4), p);
            if (drawn) {
                this.emit(p.gray('  ╭─ diagram '));
                // As drawn: its empty rows are part of it.
                for (const row of drawn) { this.wrote = true; this.blankRun = 0; this.write('  ' + row + '\n'); }
                this.emit(p.gray('  ╰─'));
                return;
            }
            this.emit(p.gray('  ╭─ mermaid '));
            const room = Math.max(20, this.width() - 6);
            for (const line of source) { for (const part of hardWrap(line, room)) { this.emit(p.gray('  ' + SYMBOLS.bar + ' ') + highlightCode(part, p)); } }
        }
        this.emit(p.gray('  ╰─'));
    }

    /** A question as a person reads it: what is asked, and the answers to choose from. */
    private flushQuestion(): void {
        const p = this.paint;
        const inside = (this.question ?? []).join('\n');
        this.question = undefined;
        const asked = lastQuestion(`<clarify>\n${inside}\n</clarify>`);
        const width = this.width() - 4;
        if (this.wrote) { this.emit(''); }
        wrap(renderInline(asked?.question || questionsAsText(`<clarify>${inside}</clarify>`).replace(/\s+/g, ' '), p), width)
            .forEach((part, i) => this.emit((i ? '  ' : p.accent('? ')) + p.bold(part)));
        if (this.optionsShown()) { this.options(asked?.options ?? []); }
    }

    private options(options: string[]): void {
        const p = this.paint;
        const width = this.width() - 4;
        options.forEach((option, i) => wrap(renderInline(option, p), width - 4)
            .forEach((part, j) => this.emit((j ? '     ' : `  ${p.accent(`${i + 1}.`)} `) + part)));
    }

    private emit(rendered: string): void {
        if (!rendered.trim()) {
            if (!this.wrote || this.blankRun > 0) { return; } // collapse leading and repeated blank lines
            this.blankRun++;
        } else { this.blankRun = 0; }
        this.wrote = true;
        this.write(rendered + '\n');
    }

    private line(raw: string): void {
        const line = sanitize(raw);
        const p = this.paint;
        if (this.hidden) {
            if (this.hidden.close.test(line)) { this.hidden = undefined; }
            return;
        }
        if (this.question) {
            const close = line.indexOf('</clarify>');
            if (close < 0) { this.question.push(line); return; }
            this.question.push(line.slice(0, close));
            this.flushQuestion();
            return;
        }
        // The block itself, not a mention of it in `code`.
        const opens = this.code ? null : /^(|.*?[^`])<clarify>(?!`)(.*)$/.exec(line);
        if (opens) {
            if (opens[1].trim()) { this.line(opens[1]); }
            if (this.table.length) { this.flushTable(); }
            this.question = [];
            if (opens[2]) { this.line(opens[2]); }
            return;
        }
        const fence = /^\s*(```+|~~~+)\s*([\w.+#-]*)\s*$/.exec(line);
        if (this.code) {
            if (fence) { this.closeCode(); return; }
            if (this.code.diagram) { this.code.diagram.push(line); return; }
            const room = Math.max(20, this.width() - 6);
            for (const part of hardWrap(line, room)) { this.emit(p.gray('  ' + SYMBOLS.bar + ' ') + highlightCode(part, p)); }
            return;
        }
        // Table rows are collected and drawn as one aligned grid when the table ends.
        if (/^\s*\|.*\|\s*$/.test(line)) { this.table.push(line); return; }
        if (this.table.length) { this.flushTable(); }
        if (fence) {
            const lang = fence[2];
            if (lang && this.toolNames.has(lang)) { this.hidden = { close: /^\s*(```+|~~~+)\s*$/ }; return; }
            this.code = { lang, ...(lang.toLowerCase() === 'mermaid' ? { diagram: [] } : {}) };
            if (!this.code.diagram) { this.emit(p.gray('  ╭─' + (lang ? ' ' + lang + ' ' : ''))); }
            return;
        }
        if (/^\s*<tool_call>/.test(line)) {
            this.hidden = { close: /<\/tool_call>/ };
            if (this.hidden.close.test(line)) { this.hidden = undefined; }
            return;
        }
        if (/^\s*<function=[\w.-]+>/.test(line)) {
            this.hidden = { close: /<\/function>/ };
            if (this.hidden.close.test(line)) { this.hidden = undefined; }
            return;
        }
        // Claude's form: an invoke element, to its closing tag, and the tags of the element around its calls
        if (/^\s*<(?:[\w-]+:)?invoke\s+name=["'][\w.-]+["']\s*>/.test(line)) {
            this.hidden = { close: /<\/(?:[\w-]+:)?invoke\s*>/ };
            if (this.hidden.close.test(line)) { this.hidden = undefined; }
            return;
        }
        if (/^\s*<\/?(?:[\w-]+:)?function_calls>\s*$/.test(line)) { return; }
        const width = this.width() - 2;
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            const text = renderInline(heading[2].replace(/\s+#+\s*$/, ''), p);
            if (this.wrote) { this.emit(''); }
            this.emit(heading[1].length <= 2 ? p.bold(p.accent(text)) : p.bold(text));
            return;
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { this.emit(p.gray('─'.repeat(Math.min(width, 60)))); return; }
        const quote = /^\s*>\s?(.*)$/.exec(line);
        if (quote) {
            for (const part of wrap(renderInline(quote[1], p), width - 2)) { this.emit(p.gray(SYMBOLS.bar + ' ') + p.italic(part)); }
            return;
        }
        const item = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
        if (item) {
            const depth = Math.floor(item[1].replace(/\t/g, '  ').length / 2);
            const pad = '  '.repeat(depth);
            const bullet = item[3] !== undefined
                ? (item[3] === ' ' ? p.gray('☐') : p.green('☑'))
                : /\d/.test(item[2]) ? p.accent(item[2]) : p.accent('•');
            const lead = pad + bullet + ' ';
            const hang = pad + ' '.repeat(displayWidth(bullet) + 1);
            wrap(renderInline(item[4], p), width - displayWidth(lead), '').forEach((part, i) => this.emit((i ? hang : lead) + part));
            return;
        }
        for (const part of wrap(renderInline(line, p), width)) { this.emit(part); }
    }

    /** Draw the collected table rows as a grid: columns sized to their content, shrunk to fit the width. */
    private flushTable(): void {
        const p = this.paint;
        const rows = this.table.splice(0);
        const separator = /^\s*\|[\s:|-]+\|\s*$/;
        const header = rows.length > 1 && separator.test(rows[1]);
        const cells = rows.filter(row => !separator.test(row))
            .map(row => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => renderInline(cell.trim(), p)));
        if (!cells.length) { return; }
        const columns = Math.max(...cells.map(row => row.length));
        for (const row of cells) { while (row.length < columns) { row.push(''); } }
        const widths = Array.from({ length: columns }, (_, c) => Math.max(1, ...cells.map(row => displayWidth(row[c]))));
        // Shrink the widest columns until the grid fits: borders take 3 columns per cell plus one.
        const room = Math.max(columns * 4 + 1, this.width() - 2);
        while (widths.reduce((sum, w) => sum + w + 3, 1) > room) {
            const widest = widths.indexOf(Math.max(...widths));
            if (widths[widest] <= 3) { break; }
            widths[widest]--;
        }
        const fit = (cell: string, w: number): string => {
            const shown = displayWidth(cell) > w ? truncate(cell, w) : cell;
            return shown + ' '.repeat(Math.max(0, w - displayWidth(shown)));
        };
        const border = (left: string, middle: string, right: string): string =>
            p.gray(left + widths.map(w => '─'.repeat(w + 2)).join(middle) + right);
        this.emit(border('┌', '┬', '┐'));
        cells.forEach((row, r) => {
            const body = row.map((cell, c) => ' ' + (header && r === 0 ? p.bold(fit(cell, widths[c])) : fit(cell, widths[c])) + ' ');
            this.emit(p.gray('│') + body.join(p.gray('│')) + p.gray('│'));
            if (header && r === 0 && cells.length > 1) { this.emit(border('├', '┼', '┤')); }
        });
        this.emit(border('└', '┴', '┘'));
    }
}
