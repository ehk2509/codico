/** Arrow-key picker for the terminal. Works alongside an active readline interface. */
import { Paint, SYMBOLS, displayWidth, truncate } from './ansi';

export interface Choice<T> {
    label: string;
    value: T;
    hint?: string;
    current?: boolean;
    /** What kind of entry it is, at the right edge (a list that mixes several). */
    tag?: string;
    /** A mark before the label (★ for a favourite). */
    mark?: string;
    /** In a list for several answers: marked from the start. */
    chosen?: boolean;
}

interface KeyInput {
    on(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
    off(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
}
interface Key { name?: string; ctrl?: boolean; shift?: boolean; meta?: boolean }
interface Out {
    write(text: string): unknown;
    columns?: number;
    on?(event: 'resize', listener: () => void): unknown;
    off?(event: 'resize', listener: () => void): unknown;
    rows?: number;
    /** Takes the rows of the menu instead of drawing at the cursor (undefined: it is closed). */
    place?(lines: string[] | undefined): void;
}

export interface SelectOptions<T> {
    title: string;
    choices: Choice<T>[];
    /** Index highlighted first (defaults to the current choice, else 0). */
    initial?: number;
    footer?: string;
    signal?: AbortSignal;
    maxVisible?: number;
    /** Typing filters the list (by label and hint); j, k, q and digits are then text, not shortcuts. */
    filter?: boolean;
    /** Told the one line the menu leaves on the screen when it closes. */
    onClose?: (line: string) => void;
    /** Leave no line behind (a menu shown again after each choice). */
    quiet?: boolean;
    /** Lines shown under the list for the highlighted choice. */
    preview?: (choice: Choice<T>) => string[];
    /** Told when another choice is highlighted, before it is drawn. */
    onMove?: (choice: Choice<T>) => void;
    /** Keys the list has of its own: true when one did something (the choices may have changed in place). */
    onKey?: (text: string | undefined, key: Key | undefined, choice: Choice<T> | undefined) => boolean;
}

/**
 * The choices whose label, hint or tag contains every typed word (case ignored): those whose label starts
 * with what was typed first, then those with it in the label, then the others. When there are none, those
 * that have the letters in their order ("snt55" for Claude Sonnet 5.5).
 */
export function filterChoices<T>(choices: Choice<T>[], query: string): Choice<T>[] {
    const typed = query.toLowerCase().trim();
    const words = typed.split(/\s+/).filter(Boolean);
    if (!words.length) { return choices; }
    const ranked = choices.flatMap((choice, at) => {
        const label = choice.label.toLowerCase();
        const all = `${label} ${choice.hint ?? ''} ${choice.tag ?? ''}`.toLowerCase();
        if (!words.every(word => all.includes(word))) { return []; }
        const starts = label.split(/[^\p{L}\p{N}]+/u).some(part => part.startsWith(words[0]));
        return [{ choice, at, rank: label.startsWith(typed) || label.startsWith('/' + typed) ? 0 : !words.every(word => label.includes(word)) ? 3 : starts ? 1 : 2 }];
    });
    if (ranked.length) { return ranked.sort((a, b) => a.rank - b.rank || a.at - b.at).map(item => item.choice); }
    const letters = words.join('');
    if (letters.length < 3) { return []; }
    return choices.filter(choice => {
        const label = choice.label.toLowerCase();
        let at = 0;
        for (const letter of letters) { at = label.indexOf(letter, at) + 1; if (!at) { return false; } }
        return true;
    });
}

/**
 * Show a list and resolve with the chosen value, or undefined on Esc / Ctrl+C / abort.
 * Keys: ↑/↓ (or k/j), 1-9 to jump, Enter to choose, Esc to cancel; with `filter`, typing narrows the list.
 */
export function select<T>(input: KeyInput, out: Out, paint: Paint, options: SelectOptions<T>): Promise<T | undefined> {
    return menu(input, out, paint, options, false).then(chosen => chosen?.[0]);
}

/** The same list for several values: Space (or the number) marks one, Enter takes the marked ones, or the highlighted one when none is. */
export function selectMany<T>(input: KeyInput, out: Out, paint: Paint, options: SelectOptions<T>): Promise<T[] | undefined> {
    return menu(input, out, paint, options, true);
}

function menu<T>(input: KeyInput, out: Out, paint: Paint, options: SelectOptions<T>, many: boolean): Promise<T[] | undefined> {
    const marked = new Set<Choice<T>>(many ? options.choices.filter(choice => choice.chosen) : []);
    if (!options.choices.length) { return Promise.resolve(undefined); }
    let query = '';
    let shown = options.choices;
    /** As many as asked for, unless the terminal is too low for them with the title, the hints and the preview. */
    const visibleRows = (): number => Math.max(1, Math.min(shown.length, options.maxVisible ?? 10, (out.rows || 24) - 4 - previewRows));
    let previewRows = 0;
    let index = options.initial ?? Math.max(0, options.choices.findIndex(c => c.current));
    let top = Math.max(0, Math.min(index - visibleRows() + 1, shown.length - visibleRows()));
    /** The rows on the screen, to draw over them. */
    let drawn: string[] = [];
    let pasting = false;
    const p = paint;
    /** Back to the first row of the menu; a terminal made narrower has wrapped rows onto more lines. */
    const erase = (): void => {
        if (!drawn.length || out.place) { return; }
        const width = out.columns || 80;
        out.write(`\x1b[${drawn.reduce((sum, row) => sum + Math.max(1, Math.ceil(displayWidth(row) / width)), 0)}A\r\x1b[J`);
    };

    const render = (): void => {
        erase();
        const preview = shown[index] ? options.preview?.(shown[index]) ?? [] : [];
        previewRows = preview.length;
        const visible = visibleRows();
        if (index < top) { top = index; }
        if (index >= top + visible) { top = index - visible + 1; }
        top = Math.max(0, Math.min(top, shown.length - visible));
        // Every row must fit on one terminal line, or the menu cannot redraw itself in place.
        const width = (out.columns || 80) - 1;
        // The hints start in one column; after a long label they start further on.
        const wide = (c: Choice<T>): number => displayWidth(c.label) + (c.mark ? 2 : 0) + (c.current ? 2 : 0);
        const column = Math.max(0, ...shown.filter(c => c.hint).map(wide).filter(size => size <= Math.min(22, width / 2)));
        const search = options.filter ? (query ? ` ${p.accent('› ' + query)}` : p.gray('  (type to filter)')) : '';
        const lines = [truncate(`${p.accent('?')} ${p.bold(options.title)}${search}`, width)];
        if (!shown.length) { lines.push(p.gray('    nothing matches')); }
        for (let i = top; i < top + visible && i < shown.length; i++) {
            const c = shown[i];
            const active = i === index;
            const number = options.filter ? '' : i < 9 ? `${i + 1}. ` : '   ';
            const mark = c.current ? p.green(' ' + SYMBOLS.check) : '';
            const box = !many ? '' : marked.has(c) ? p.green('[✓] ') : '[ ] ';
            const label = box + (c.mark ? p.yellow(c.mark) + ' ' : '') + (active ? p.accent(p.bold(c.label)) : c.label);
            const hint = c.hint ? p.gray(' '.repeat(Math.max(0, column - wide(c)) + 2) + c.hint) : '';
            const row = `${active ? p.accent(SYMBOLS.prompt) : ' '} ${p.gray(number)}${label}${mark}${hint}`;
            if (!c.tag || width < 50) { lines.push(truncate(row, width)); continue; }
            const fitted = truncate(row, width - displayWidth(c.tag) - 2);
            lines.push(fitted + ' '.repeat(Math.max(2, width - displayWidth(fitted) - displayWidth(c.tag))) + p.gray(c.tag));
        }
        for (const line of preview) { lines.push(truncate(line, width)); }
        const more = shown.length > visible ? `${index + 1}/${shown.length} · ` : '';
        lines.push(truncate(p.gray(`  ${more}${options.footer ?? (many ? '↑↓ to move · space to mark · enter when done · esc to cancel' : '↑↓ to move · enter to choose · esc to cancel')}`), width));
        if (out.place) { out.place(lines); return; }
        out.write(lines.join('\n') + '\n');
        drawn = lines;
    };

    return new Promise(resolve => {
        const finish = (chosen: Choice<T>[] | undefined): void => {
            input.off('keypress', onKey);
            out.off?.('resize', render);
            options.signal?.removeEventListener('abort', onAbort);
            // Collapse the menu to one summary line.
            erase();
            out.place?.(undefined);
            if (!options.quiet) {
                const said = chosen ? p.accent(chosen.map(c => c.label).join(', ')) : p.gray('cancelled');
                const line = truncate(`${p.accent('?')} ${p.bold(options.title)} ${said}`, (out.columns || 80) - 1) + '\n';
                out.write(line);
                options.onClose?.(line);
            }
            resolve(chosen?.map(c => c.value));
        };
        const choose = (): void => {
            const c = shown[index];
            if (c) { finish(many && marked.size ? options.choices.filter(choice => marked.has(choice)) : [c]); }
        };
        const mark = (): void => { const c = shown[index]; if (c) { if (!marked.delete(c)) { marked.add(c); } render(); } };
        const refilter = (): void => { shown = filterChoices(options.choices, query); index = 0; top = 0; moved(); render(); };
        const moved = (): void => { if (shown[index]) { options.onMove?.(shown[index]); } };
        const move = (to: number): void => { index = to; moved(); render(); };
        const onKey = (text: string | undefined, key: Key | undefined): void => {
            const name = key?.name;
            const count = Math.max(1, shown.length);
            // Pasted text can filter the list, but a line break in it is not an Enter.
            if (name === 'paste-start' || name === 'paste-end') { pasting = name === 'paste-start'; return; }
            if (pasting && !(options.filter && text && text >= ' ')) { return; }
            // Taken before the list may be arranged anew: the same entry stays highlighted, wherever it is then.
            const value = shown[index]?.value;
            if (!pasting && options.onKey?.(text, key, shown[index])) {
                shown = filterChoices(options.choices, query);
                index = Math.max(0, shown.findIndex(c => c.value === value));
                render();
                return;
            }
            if (name === 'up' || (!options.filter && text === 'k')) { move((index - 1 + count) % count); }
            else if (name === 'down' || (!options.filter && text === 'j') || (name === 'tab' && !key?.shift)) { move((index + 1) % count); }
            else if (name === 'pageup') { move(Math.max(0, index - visibleRows())); }
            else if (name === 'pagedown') { move(Math.min(count - 1, index + visibleRows())); }
            else if (many && name === 'space') { mark(); }
            else if (name === 'return' || name === 'enter') { choose(); }
            else if (name === 'escape' || (key?.ctrl && name === 'c') || (!options.filter && text === 'q')) { finish(undefined); }
            else if (options.filter && name === 'backspace') { if (query) { query = query.slice(0, -1); refilter(); } }
            else if (options.filter && text && text.length === 1 && text >= ' ' && !key?.ctrl && !key?.meta) { query += text; refilter(); }
            else if (!options.filter && text && /^[1-9]$/.test(text) && Number(text) <= shown.length) { index = Number(text) - 1; if (many) { mark(); } else { choose(); } }
        };
        const onAbort = (): void => finish(undefined);
        if (options.signal?.aborted) { resolve(undefined); return; }
        input.on('keypress', onKey);
        out.on?.('resize', render);
        options.signal?.addEventListener('abort', onAbort, { once: true });
        render();
    });
}
