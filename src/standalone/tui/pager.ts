/**
 * A full-screen view that scrolls, searches and jumps between places in long content. It uses the
 * terminal's alternate screen, so what was on the screen is there again once it closes. What it shows
 * comes from a PagerContent: the conversation, the changes, or plain text.
 */
import { Paint, SYMBOLS, cutColumns, displayWidth, sanitize, stripAnsi, truncate, wrapStyled } from './ansi';
import type { Key, MouseEvent } from './keys';

export interface PagerRow {
    /** Styled text that fits the width. */
    text: string;
    /** ← and → stop here (a message, a change). */
    section?: boolean;
    /** Tab stops here, and Enter works on it (a step, a file). */
    item?: number;
}

export type PagerAnswer = 'changed' | 'close' | 'handled' | undefined;

export interface PagerContent {
    title(): string;
    /** The rows for this width; `selected` is the item Tab stopped at. */
    rows(width: number, selected: number | undefined): PagerRow[];
    /** Keys of its own, in a few words each, the most useful first: as many as fit are shown. */
    hints(): string[];
    /** A key the pager has no use for. 'changed': the rows are asked for again, at the same place. */
    key?(text: string | undefined, key: Key, selected: number | undefined): PagerAnswer | { notice: string };
    /** Text is searched for: show what holds it (open what is folded). */
    searching?(query: string): void;
    /** For content that goes on changing while it is shown: a number that is another one after each change. */
    version?(): number;
}

export interface KeyInput {
    on(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
    on(event: 'mouse', listener: (event: MouseEvent) => void): unknown;
    off(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
    off(event: 'mouse', listener: (event: MouseEvent) => void): unknown;
}
export interface PagerScreen {
    write(text: string): unknown;
    columns?: number;
    rows?: number;
    on?(event: 'resize', listener: () => void): unknown;
    off?(event: 'resize', listener: () => void): unknown;
}

export interface PagerOptions {
    signal?: AbortSignal;
    /** The item shown and selected first. */
    item?: number;
    /** Start at the end. */
    end?: boolean;
    /** Start with this search, or with an empty one to type. */
    query?: string;
    /** The screen is one of its own already: it is not left when the view closes. */
    nested?: boolean;
}

/** The text with every place that matches marked: in reverse on the row the search is at, underlined on the others. */
function highlighted(text: string, query: string, paint: Paint, here: boolean): string {
    const plain = stripAnsi(text);
    const lower = plain.toLowerCase();
    const mark = (found: string): string => here ? paint.inverse(paint.bold(found)) : paint.underline(paint.accent(found));
    let out = '';
    let from = 0;
    for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, from)) {
        out += plain.slice(from, at) + mark(plain.slice(at, at + query.length));
        from = at + query.length;
    }
    return out + plain.slice(from);
}

/** Show the content until the person closes it (esc, q, ctrl+c) or the signal aborts. */
export function page(input: KeyInput, out: PagerScreen, paint: Paint, content: PagerContent, options: PagerOptions = {}): Promise<void> {
    if (options.signal?.aborted) { return Promise.resolve(); }
    let rows: PagerRow[] = [];
    let top = 0;
    /** The row last jumped to (a match, a section): the next jump starts from it, also at the end where the view cannot scroll further. */
    let place: number | undefined;
    let selected = options.item;
    let query = (options.query ?? '').toLowerCase();
    /** The search is being typed. */
    let typing = options.query === '';
    let notice = '';
    const columns = (): number => Math.max(20, (out.columns || 80) - 1);
    const height = (): number => Math.max(1, (out.rows || 24) - 2);
    const matches = (): number[] => query ? rows.flatMap((row, i) => stripAnsi(row.text).toLowerCase().includes(query) ? [i] : []) : [];
    const clamp = (): void => { top = Math.max(0, Math.min(top, rows.length - height())); };
    const layout = (): void => { rows = content.rows(columns(), selected); };

    /** What the last line says: how to leave is always there, the rest as far as there is room. */
    const help = (first: string[]): string => {
        const last = query ? 'esc ends the search' : 'esc closes';
        const parts = [...first];
        const width = (items: string[]): number => displayWidth(items.join(' · '));
        for (const hint of [...(query ? [] : ['/ search']), ...content.hints()]) { if (width([...parts, hint, last]) <= columns()) { parts.push(hint); } }
        return [...parts, last].map(part => paint.gray(part)).join(paint.gray(' · '));
    };

    const draw = (): void => {
        clamp();
        const found = matches();
        const at = place !== undefined && found.includes(place) ? found.indexOf(place) : found.findIndex(row => row >= top);
        const here = found[at < 0 ? found.length - 1 : at];
        let frame = '\x1b[?25l\x1b[H\x1b[2K' + truncate(content.title(), columns()) + '\r\n';
        for (let i = 0; i < height(); i++) {
            const row = rows[top + i];
            frame += '\x1b[2K' + (!row ? '' : query && stripAnsi(row.text).toLowerCase().includes(query) ? highlighted(row.text, query, paint, top + i === here) : row.text) + '\r\n';
        }
        const share = rows.length > height() ? `${Math.min(100, Math.round(100 * (top + height()) / rows.length))}%` : '';
        const status = typing ? `${paint.accent('search ' + SYMBOLS.prompt)} ${query}`
            : notice || help([
                ...(query ? [paint.accent(`"${truncate(query, 30)}"`) + ` ${found.length ? `${(at < 0 ? found.length - 1 : at) + 1} of ${found.length} · n N` : 'not found'}`] : []),
                ...(share ? [share] : []),
            ]);
        frame += '\x1b[2K' + truncate(status, columns()) + (typing ? '\x1b[?25h' : '');
        out.write(frame);
        notice = '';
    };
    const goTo = (row: number): void => { place = row; top = Math.max(0, row - 1); draw(); };
    const scroll = (to: number): void => { place = undefined; top = to; draw(); };
    const step = (list: number[], from: number, direction: 1 | -1): number | undefined => direction > 0 ? list.find(row => row > from) : [...list].reverse().find(row => row < from);

    return new Promise(resolve => {
        // What changes by itself is drawn again; a view at its end stays there, any other where it is.
        let version = content.version?.();
        const follow = !content.version ? undefined : setInterval(() => {
            const now = content.version!();
            if (now === version) { return; }
            version = now;
            const atEnd = top >= rows.length - height();
            layout();
            if (atEnd) { top = rows.length; }
            draw();
        }, 250);
        const close = (): void => {
            clearInterval(follow);
            input.off('keypress', onKey);
            input.off('mouse', onMouse);
            out.off?.('resize', onResize);
            options.signal?.removeEventListener('abort', close);
            out.write((options.nested ? '' : '\x1b[?1049l') + '\x1b[?25h');
            resolve();
        };
        const onResize = (): void => {
            const share = rows.length ? top / rows.length : 0;
            layout();
            top = Math.round(share * rows.length);
            draw();
        };
        const search = (): void => {
            typing = false;
            if (!query) { draw(); return; }
            content.searching?.(query);
            layout();
            const found = matches();
            // From where the person is, else from the start.
            const next = found.find(row => row >= top) ?? found[0];
            if (next !== undefined) { goTo(next); } else { draw(); }
        };
        const onMouse = (event: MouseEvent): void => {
            if (event.kind === 'release') { return; }
            if (event.kind !== 'press') { scroll(top + (event.kind === 'up' ? -3 : 3)); return; }
            const row = rows[top + event.y - 2];
            // A click on a step or a file is Tab and Enter in one.
            if (row?.item === undefined) { return; }
            selected = row.item;
            layout();
            onKey(undefined, { name: 'return' });
        };
        const onKey = (text: string | undefined, raw: Key | undefined): void => {
            const key = raw ?? {};
            const name = key.name;
            if (typing) {
                if (name === 'escape' || (key.ctrl && name === 'c')) { typing = false; query = ''; draw(); }
                else if (name === 'return' || name === 'enter') { search(); }
                else if (name === 'backspace') { query = query.slice(0, -1); draw(); }
                else if (key.ctrl && name === 'u') { query = ''; draw(); }
                else if (text && text >= ' ' && !key.ctrl && !key.meta) { query += text.toLowerCase(); draw(); }
                return;
            }
            const answer = content.key?.(text, key, selected);
            if (answer === 'close') { close(); return; }
            if (answer === 'handled') { draw(); return; }
            if (answer === 'changed') {
                // What was at the top stays there: the selected item when there is one in view, else the same share of the content.
                const before = selected === undefined ? -1 : rows.findIndex(row => row.item === selected);
                const offset = before - top;
                layout();
                const now = selected === undefined ? -1 : rows.findIndex(row => row.item === selected);
                if (before >= 0 && now >= 0) { top = now - offset; }
                draw();
                return;
            }
            if (answer) { notice = paint.accent(answer.notice); draw(); return; }
            if (name === 'escape' || text === 'q' || (key.ctrl && name === 'c')) {
                if (query && name === 'escape') { query = ''; draw(); return; }
                close();
                return;
            }
            const pageRows = Math.max(1, height() - 1);
            if (name === 'up' || text === 'k') { scroll(top - 1); }
            else if (name === 'down' || text === 'j') { scroll(top + 1); }
            else if (name === 'pageup' || text === 'b') { scroll(top - pageRows); }
            else if (name === 'pagedown' || name === 'space' || text === 'f') { scroll(top + pageRows); }
            else if (name === 'home' || (text === 'g' && !key.shift)) { scroll(0); }
            else if (name === 'end' || text === 'G') { scroll(rows.length); }
            else if (text === '/' || (key.ctrl && name === 'f')) { typing = true; query = ''; draw(); }
            else if ((text === 'n' || text === 'N') && query) {
                const found = matches();
                const next = step(found, place ?? top, text === 'n' ? 1 : -1) ?? (text === 'n' ? found[0] : found[found.length - 1]);
                if (next !== undefined) { goTo(next); }
            }
            else if (name === 'left' || name === 'right') {
                const sections = rows.flatMap((row, i) => row.section ? [i] : []);
                const next = step(sections, place ?? top, name === 'right' ? 1 : -1);
                if (next !== undefined) { goTo(next); } else if (name === 'left') { goTo(0); }
            }
            else if (name === 'tab') {
                const items = rows.flatMap((row, i) => row.item !== undefined ? [i] : []);
                if (!items.length) { return; }
                const at = selected === undefined ? top : rows.findIndex(row => row.item === selected);
                const next = step(items, selected === undefined ? at - 1 : at, key.shift ? -1 : 1) ?? (key.shift ? items[items.length - 1] : items[0]);
                selected = rows[next].item;
                layout();
                const row = rows.findIndex(candidate => candidate.item === selected);
                // Only as far as needed to see it.
                if (row < top + 1) { top = row - 1; } else if (row > top + height() - 3) { top = row - 2; }
                draw();
            }
        };
        layout();
        if (options.end) { top = rows.length; }
        if (selected !== undefined) { top = Math.max(0, rows.findIndex(row => row.item === selected) - 1); }
        out.write((options.nested ? '' : '\x1b[?1049h') + '\x1b[2J');
        if (query && !typing) { search(); } else { draw(); }
        input.on('keypress', onKey);
        input.on('mouse', onMouse);
        out.on?.('resize', onResize);
        options.signal?.addEventListener('abort', close, { once: true });
    });
}

/** Lines of text for the pager, each with the way it is coloured. */
export function plainText(title: string, lines: { text: string; style?: (text: string) => string }[]): PagerContent {
    return {
        title: () => title,
        rows: width => lines.flatMap(({ text, style }) => cutColumns(sanitize(text).replace(/\t/g, '    '), width).map(part => ({ text: style ? style(part) : part }))),
        hints: () => ['↑↓ pgup pgdn'],
    };
}

/** Text that is styled already (the help), wrapped at words; "key   what it does" goes on under what it does. */
export function styledText(title: string, text: string): PagerContent {
    const indent = (line: string): string => ' '.repeat(displayWidth(/^ *(?:\S+(?: \S+)* {2,})?/.exec(stripAnsi(line))![0]));
    return { title: () => title, rows: width => text.split('\n').flatMap(line => wrapStyled(line, width, indent(line))).map(row => ({ text: row })), hints: () => ['↑↓ pgup pgdn'] };
}
