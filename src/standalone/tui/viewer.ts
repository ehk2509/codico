/**
 * A full-screen, scrollable view of text too long for the transcript: a whole diff, the full output of
 * a command. It uses the terminal's alternate screen, so the transcript is as it was once it closes.
 */
import { Paint, cutColumns, sanitize, truncate } from './ansi';

/** One line of the text, and how it is coloured (after it is cut to the width, so colours never break). */
export interface ViewLine { text: string; style?: (text: string) => string }

interface Key { name?: string; ctrl?: boolean; shift?: boolean; meta?: boolean }
interface KeyInput {
    on(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
    off(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
}
interface Out {
    write(text: string): unknown;
    columns?: number;
    rows?: number;
    on?(event: 'resize', listener: () => void): unknown;
    off?(event: 'resize', listener: () => void): unknown;
}

export interface ViewOptions {
    title: string;
    lines: ViewLine[];
    /** Index of the line shown at the top first. */
    start?: number;
    signal?: AbortSignal;
}

/** Show the text until the person closes it (esc, q, ctrl+c, ctrl+o) or the signal aborts. */
export function view(input: KeyInput, out: Out, paint: Paint, options: ViewOptions): Promise<void> {
    if (options.signal?.aborted) { return Promise.resolve(); }
    const lines = options.lines.map(line => ({ text: sanitize(line.text).replace(/\t/g, '    ').replace(/\n/g, ' '), style: line.style }));
    let rows: { text: string; line: number }[] = [];
    let top = 0;
    const columns = (): number => Math.max(20, (out.columns || 80) - 1);
    const bodyRows = (): number => Math.max(1, (out.rows || 24) - 2);

    /** Cut the lines to the width, with this line at the top. */
    const layout = (first: number): void => {
        rows = [];
        let at = 0;
        lines.forEach((line, index) => {
            if (index === first) { at = rows.length; }
            for (const text of cutColumns(line.text, columns())) { rows.push({ text, line: index }); }
        });
        top = at;
    };
    const draw = (): void => {
        const body = bodyRows();
        top = Math.max(0, Math.min(top, rows.length - body));
        let frame = '\x1b[H\x1b[2K' + truncate(`${paint.accent('●')} ${paint.bold(options.title)}`, columns()) + '\r\n';
        for (let i = 0; i < body; i++) {
            const row = rows[top + i];
            const style = row ? lines[row.line].style : undefined;
            frame += '\x1b[2K' + (row ? style ? style(row.text) : row.text : '') + '\r\n';
        }
        const last = Math.min(rows.length, top + body);
        const place = rows.length > body ? `${rows[top].line + 1}–${rows[last - 1].line + 1} of ${lines.length} lines · ↑↓ pgup pgdn home end · ` : '';
        frame += '\x1b[2K' + truncate(paint.gray(`${place}esc closes`), columns());
        out.write(frame);
    };

    return new Promise(resolve => {
        const close = (): void => {
            input.off('keypress', onKey);
            out.off?.('resize', onResize);
            options.signal?.removeEventListener('abort', close);
            out.write('\x1b[?1049l\x1b[?25h');
            resolve();
        };
        const onResize = (): void => { layout(rows[top]?.line ?? 0); draw(); };
        const onKey = (text: string | undefined, key: Key | undefined): void => {
            const name = key?.name;
            const page = Math.max(1, bodyRows() - 1);
            if (name === 'escape' || text === 'q' || (key?.ctrl && (name === 'c' || name === 'o'))) { close(); return; }
            if (name === 'up' || text === 'k') { top--; }
            else if (name === 'down' || text === 'j' || name === 'return') { top++; }
            else if (name === 'pageup' || text === 'b') { top -= page; }
            else if (name === 'pagedown' || name === 'space' || text === 'f') { top += page; }
            else if (name === 'home' || text === 'g') { top = 0; }
            else if (name === 'end' || text === 'G') { top = rows.length; }
            else { return; }
            draw();
        };
        layout(options.start ?? 0);
        out.write('\x1b[?1049h\x1b[?25l\x1b[2J');
        draw();
        input.on('keypress', onKey);
        out.on?.('resize', onResize);
        options.signal?.addEventListener('abort', close, { once: true });
    });
}
