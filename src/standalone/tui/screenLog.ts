/**
 * What was printed above the input box, kept to draw the screen again after the terminal changes size:
 * the terminal re-wraps what is on it, the old input box included, so nothing on it stays where it was.
 */
import { OpenStyles, displayWidth, stripAnsi, styleSequences, wrapStyled } from './ansi';

const MAX_CHARS = 300_000;

/** Cursor movement and erasing mean nothing in a log; colours (which end in "m") and links are kept. */
const withoutMovement = (line: string): string =>
    // eslint-disable-next-line no-control-regex
    line.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, sequence => sequence.endsWith('m') ? sequence : '');
/** A line as it was last: one drawn over itself (a progress bar) counts once. */
const settled = (line: string): string => withoutMovement(line).replace(/\r+$/, '').replace(/^[^\n]*\r/, '');

/** Screen rows a line takes at this width. */
function rowsOf(line: string, columns: number): number {
    return Math.max(1, Math.ceil(displayWidth(line.replace(/\t/g, '        ')) / columns));
}

export class ScreenLog {
    private text = '';

    append(text: string): void {
        this.text += text;
        if (this.text.length > MAX_CHARS * 1.2) {
            const cut = this.text.indexOf('\n', this.text.length - MAX_CHARS);
            this.text = cut >= 0 ? this.text.slice(cut + 1) : this.text.slice(-MAX_CHARS);
        }
    }

    clear(): void { this.text = ''; }

    /** Everything that is kept. */
    get all(): string { return this.text; }

    /** Nothing is above the next line, or an empty line is. */
    get endsBlank(): boolean {
        // eslint-disable-next-line no-control-regex
        return !this.text || /(?:^|\n)[ \t]*\n$/.test(withoutMovement(this.text.slice(-400)).replace(/\x1b\[[0-9;]*m/g, ''));
    }

    /**
     * The end of the log that fits this many rows with the cursor after it, ready to print, and the rows
     * it takes (counting the one the cursor is on).
     */
    tail(rows: number, columns: number): { text: string; rows: number } {
        const lines = this.text.split('\n');
        const kept: string[] = [];
        let used = 0;
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = settled(lines[i]);
            const height = rowsOf(line, columns);
            if (used + height > rows) { break; }
            used += height;
            kept.unshift(line);
        }
        return { text: kept.join('\n'), rows: used };
    }
}

/** Rows kept to scroll back to, and how much of a line without an end is shown (a minified file). */
const MAX_ROWS = 20_000;
const MAX_LINE = 20_000;

/**
 * The same text as the rows of a column, for a screen that scrolls by itself: each line is wrapped once,
 * and only what is new after that. Every row carries its own colours, so any part of them can be drawn.
 */
export class ColumnRows {
    private rows: string[] = [];
    /** The last line, which has no end yet, and the colours open where it starts. */
    private partial = '';
    private open = new OpenStyles();

    constructor(private readonly width: number, text = '') { this.append(text); }

    get length(): number { return this.rows.length + (this.partial ? this.wrap(this.partial).length : 0); }

    append(text: string): void {
        const lines = (this.partial + text).split('\n');
        this.partial = lines.pop()!;
        // Of a line that is drawn over itself (a progress bar) only the last version counts: the others need not be kept.
        const over = this.partial.lastIndexOf('\r', this.partial.length - 2);
        const before = over > 0 ? this.partial.slice(0, over) : '';
        if (over >= 0) { this.partial = this.partial.slice(over + 1); }
        for (const line of lines) {
            this.rows.push(...this.wrap(line));
            for (const sequence of styleSequences(line)) { this.open.read(sequence); }
        }
        for (const sequence of styleSequences(before)) { this.open.read(sequence); }
        if (this.rows.length > MAX_ROWS * 1.1) { this.rows.splice(0, this.rows.length - MAX_ROWS); }
    }

    /** `count` rows that end `back` rows before the last one. */
    view(count: number, back = 0): string[] {
        const all = this.partial ? [...this.rows.slice(-(count + back + 1)), ...this.wrap(this.partial)] : this.rows.slice(-(count + back));
        const end = all.length - back;
        return all.slice(Math.max(0, end - count), Math.max(0, end));
    }

    private wrap(line: string): string[] {
        const text = this.open.start + (line.length > MAX_LINE ? settled(line.slice(0, MAX_LINE)) + '…' : settled(line)).replace(/\t/g, '        ');
        return wrapStyled(text, this.width, /^ */.exec(stripAnsi(text))![0]).map(row => {
            // Nothing may go on into what is drawn next to the row.
            const styles = new OpenStyles();
            for (const sequence of styleSequences(row)) { styles.read(sequence); }
            return row + styles.end;
        });
    }
}
