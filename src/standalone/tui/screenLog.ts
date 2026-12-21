/**
 * What was printed above the input box, kept to draw the screen again after the terminal changes size:
 * the terminal re-wraps what is on it, the old input box included, so nothing on it stays where it was.
 */
import { displayWidth } from './ansi';

const MAX_CHARS = 300_000;

/** Cursor movement and erasing mean nothing in a log; colours (which end in "m") and links are kept. */
const withoutMovement = (line: string): string =>
    // eslint-disable-next-line no-control-regex
    line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, sequence => sequence.endsWith('m') ? sequence : '');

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
            // A line drawn over itself (a progress bar) counts as it was last.
            const line = withoutMovement(lines[i]).replace(/\r+$/, '').replace(/^[^\n]*\r/, '');
            const height = rowsOf(line, columns);
            if (used + height > rows) { break; }
            used += height;
            kept.unshift(line);
        }
        return { text: kept.join('\n'), rows: used };
    }
}
