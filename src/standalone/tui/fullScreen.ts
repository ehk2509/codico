/**
 * The wide layout: a screen of its own (the terminal's alternate screen) with the transcript and the input
 * box in the left column and a side panel in the right one. The terminal cannot scroll one column, so the
 * transcript scrolls here: the rows to show are taken from the log. Each frame is compared with the one
 * before it and only rows that changed are written.
 */
import { Paint, displayWidth, truncate } from './ansi';
import { ColumnRows, ScreenLog } from './screenLog';

export interface FrameParts {
    /** The rows at the bottom of the left column: the input box and what belongs to it, or a menu. */
    bottom: string[];
    /** Where the cursor stands in them; undefined hides it. */
    cursor?: { row: number; column: number };
    /** The side panel, for this many rows and columns. */
    side?: (rows: number, width: number) => string[];
}

/** The left column and the side panel need this much room together. */
export const MIN_COLUMNS_FOR_PANEL = 100;

/** The side panel's share of the terminal's width, in percent, when the person set one (panelWidth). */
let panelShare: number | undefined;
export function setPanelShare(percent: number | undefined): void { panelShare = percent; }

/** Columns of the side panel in a terminal of this width; 0: no room for one. The left column keeps 60. */
export function panelWidth(columns: number): number {
    if (columns < MIN_COLUMNS_FOR_PANEL) { return 0; }
    if (panelShare !== undefined) { return Math.max(24, Math.min(columns - 63, Math.round(columns * panelShare / 100))); }
    return Math.max(30, Math.min(52, Math.round(columns * 0.28)));
}

/** The share a panel edge dropped at column `x` (1-based) gives, in whole percent from 15 to 60. */
export function shareAt(x: number, columns: number): number {
    return Math.max(15, Math.min(60, Math.round(((columns - x - 1) / columns) * 100)));
}

// Clicks and the wheel are reported (1000) as numbers (1006), not typed as arrow keys (1007).
const MOUSE_ON = '\x1b[?1007l\x1b[?1000h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';
const WHEEL_IGNORED = '\x1b[?1007l';

export class FullScreen {
    private rows: ColumnRows | undefined;
    private rowsWidth = 0;
    /** Rows scrolled up from the end. */
    private back = 0;
    private drawn: string[] = [];
    private entered = false;
    private side = true;

    constructor(
        private readonly write: (text: string) => void,
        private readonly size: () => { columns: number; rows: number },
        private readonly log: ScreenLog,
        private readonly paint: Paint,
        private readonly mouse: () => boolean,
    ) { }

    get active(): boolean { return this.entered; }

    /** Whether the side panel is wanted (it needs a wide terminal too). */
    get panel(): boolean { return this.side; }
    set panel(shown: boolean) { this.side = shown; this.rows = undefined; this.drawn = []; }

    /** Columns of the panel now, 0 without one. */
    get panelColumns(): number { return this.side ? panelWidth(this.size().columns) : 0; }

    /** Columns of the left column. */
    get width(): number {
        const panel = this.panelColumns;
        return Math.max(20, panel ? this.size().columns - panel - 3 : this.size().columns - 1);
    }

    enter(): void {
        if (this.entered) { return; }
        this.entered = true;
        this.rows = undefined;
        this.drawn = [];
        this.write('\x1b[?1049h\x1b[2J' + (this.mouse() ? MOUSE_ON : WHEEL_IGNORED));
    }

    leave(): void {
        if (!this.entered) { return; }
        this.entered = false;
        this.write(MOUSE_OFF + '\x1b[?1049l\x1b[?25h');
    }

    /** Draw every row anew the next time: something else has written to the screen, or its size changed. */
    invalidate(): void { this.drawn = []; if (this.entered) { this.write('\x1b[0m\x1b[2J'); } }

    /** Text that is about to be added to the log. */
    append(text: string): void {
        const rows = this.column();
        const before = rows.length;
        rows.append(text);
        // Someone reading further up keeps their place.
        if (this.back) { this.back += Math.max(0, rows.length - before); }
    }

    /** The log was cleared. */
    reset(): void { this.rows = undefined; this.back = 0; }

    /** Scroll by rows (up: positive); true when there was somewhere to go. */
    scroll(rows: number, visible: number): boolean {
        const before = this.back;
        this.back = Math.max(0, Math.min(this.column().length - visible, this.back + rows));
        return this.back !== before;
    }

    toEnd(): void { this.back = 0; }
    get scrolledUp(): number { return this.back; }

    private column(): ColumnRows {
        if (!this.rows || this.rowsWidth !== this.width) {
            this.rowsWidth = this.width;
            this.rows = new ColumnRows(this.width, this.log.all);
        }
        return this.rows;
    }

    draw(parts: FrameParts): void {
        if (!this.entered) { return; }
        const total = Math.max(6, this.size().rows);
        const { width } = this;
        const panel = this.panelColumns;
        const bottom = parts.bottom.slice(-(total - 1));
        const visible = total - bottom.length;
        this.back = Math.max(0, Math.min(this.back, this.column().length - visible));
        const left = this.column().view(visible, this.back);
        while (left.length < visible) { left.push(''); }
        if (this.back) {
            const note = ` ↓ ${this.back} more row${this.back === 1 ? '' : 's'} · pgdn · end `;
            left[visible - 1] = this.paint.gray('─'.repeat(Math.max(0, width - displayWidth(note)))) + this.paint.accent(note);
        }
        left.push(...bottom);
        const right = panel ? parts.side?.(total, panel) ?? [] : [];
        let frame = '';
        for (let row = 0; row < total; row++) {
            const text = truncate(left[row] ?? '', width);
            const beside = panel ? `\x1b[${row + 1};${width + 2}H${this.paint.gray('│')} ${truncate(right[row] ?? '', panel)}` : '';
            const line = text + '\x1b[0m' + beside;
            if (this.drawn[row] === line) { continue; }
            this.drawn[row] = line;
            frame += `\x1b[${row + 1};1H\x1b[2K${line}`;
        }
        this.drawn.length = total;
        const cursor = parts.cursor ? `\x1b[${visible + parts.cursor.row + (parts.bottom.length > bottom.length ? bottom.length - parts.bottom.length : 0) + 1};${parts.cursor.column + 1}H\x1b[?25h` : '';
        // Drawn in one go where the terminal can (2026), so nothing flickers.
        this.write('\x1b[?2026h\x1b[?25l' + frame + cursor + '\x1b[?2026l');
    }
}
