/**
 * A Claude Code-style input area pinned to the bottom of the terminal: an activity line (the
 * spinner), the input box (it grows with multi-line or long input) and a status line, or a panel of
 * suggestions or shortcuts in its place. Everything the program prints appears above it, so the user
 * can type at any time, including while the agent works.
 *
 * It uses a scroll region (DECSTBM): only the rows above the footer scroll, and the footer is drawn at
 * fixed rows below them. Output is written at the saved output cursor (DECSC/DECRC) and never makes
 * the footer move, so nothing has to be erased and redrawn as text scrolls. (Erasing and redrawing a
 * footer under scrolling text is mis-rendered by Windows' ConPTY, which batches screen updates.)
 * When the footer changes height, the region is moved and the transcript scrolled to make room.
 * Programs that draw with cursor movement of their own (the pickers) suspend the footer.
 *
 * When the terminal changes size it re-wraps everything on it, the old footer included. Nothing on it
 * can then be found again, so the screen is drawn anew from a log of what was printed.
 *
 * That is the compact layout. In the wide one (fullScreen.ts) the same rows are the bottom of a column on a
 * screen of its own, next to a side panel; what was printed goes to the terminal when that screen closes.
 */
import { Paint, displayWidth, truncate } from './ansi';
import { FullScreen } from './fullScreen';
import { ScreenLog } from './screenLog';

type Write = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

export interface FooterInput {
    /** The text being edited and the cursor position in it (readline's line and cursor). */
    line: string;
    cursor: number;
}

/** Rows around the input: activity, rule above, rule below, and one status (or panel) row at least. */
const FIXED_ROWS = 4;
/** Dragging a window edge gives many sizes in a row: the screen is drawn again once they stop. */
const RESIZE_SETTLES_MS = 60;
const SAVE = '\x1b7';
const RESTORE = '\x1b8';

/** The terminal for something that draws the whole of it. */
export interface TerminalScreen {
    write(text: string): void;
    readonly columns: number;
    readonly rows: number;
    on(event: 'resize', listener: () => void): void;
    off(event: 'resize', listener: () => void): void;
    /** Where a menu cannot draw at the cursor: its rows, in place of the input box; undefined: it is closed. */
    place?(lines: string[] | undefined): void;
}

/** Where the cursor goes in the input box, and the rows that show the input. */
export interface InputLayout { rows: string[]; cursorRow: number; cursorColumn: number }

/**
 * Lay out input text in the box: wrapped at the box width, line breaks kept, the prompt on the first
 * row and an indent on the others; at most maxRows rows, scrolled so the cursor row is visible.
 */
export function layoutInput(line: string, cursor: number, prompt: string, width: number, maxRows: number, paint: Paint, placeholder = ''): InputLayout {
    const promptWidth = displayWidth(prompt);
    const room = Math.max(8, width - promptWidth);
    if (!line) {
        return { rows: [prompt + (placeholder ? paint.gray(truncate(placeholder, room)) : '')], cursorRow: 0, cursorColumn: promptWidth };
    }
    const rows: string[] = [];
    let current = '';
    let used = 0;
    let cursorRow = -1;
    let cursorColumn = 0;
    let index = 0;
    for (const char of line) {
        // The cursor sits before this character, on whichever row the character lands.
        const here = index === cursor;
        index += char.length;
        if (char === '\n' || char === '\r') {
            if (here) { cursorRow = rows.length; cursorColumn = used; }
            rows.push(current); current = ''; used = 0;
            continue;
        }
        const shown = char === '\t' ? '    ' : char < ' ' ? '' : char;
        const width = displayWidth(shown);
        if (used + width > room) { rows.push(current); current = ''; used = 0; }
        if (here) { cursorRow = rows.length; cursorColumn = used; }
        current += shown;
        used += width;
    }
    if (cursorRow < 0) {
        // The cursor is at the end; past the last column it goes to a fresh row.
        if (used >= room) { rows.push(current); current = ''; used = 0; }
        cursorRow = rows.length;
        cursorColumn = used;
    }
    rows.push(current);
    const indent = ' '.repeat(promptWidth);
    const all = rows.map((row, i) => (i === 0 ? prompt : indent) + row);
    if (all.length <= maxRows) { return { rows: all, cursorRow, cursorColumn: promptWidth + cursorColumn }; }
    const first = Math.min(Math.max(0, cursorRow - maxRows + 1), all.length - maxRows);
    const shown = all.slice(first, first + maxRows);
    // Hidden rows are marked where the indent is, so the box still reads as one message.
    if (first > 0) { shown[0] = paint.gray('…'.padEnd(promptWidth)) + shown[0].slice(promptWidth); }
    if (first + maxRows < all.length) { shown[shown.length - 1] = paint.gray('…'.padEnd(promptWidth)) + shown[shown.length - 1].slice(promptWidth); }
    return { rows: shown, cursorRow: cursorRow - first, cursorColumn: promptWidth + cursorColumn };
}

export class Footer {
    private attached = false;
    private suspended = 0;
    /** The scroll region is set and the footer rows are reserved. */
    private placed = false;
    /** Rows currently reserved at the bottom. */
    private height = 0;
    private originalOut: Write | undefined;
    private originalErr: Write | undefined;
    /** The streams' own write functions, put back exactly as they were on detach. */
    private ownOut: NodeJS.WriteStream['write'] | undefined;
    private ownErr: NodeJS.WriteStream['write'] | undefined;
    private activity: string | undefined;
    private readonly log = new ScreenLog();
    /** The terminal changed size and the screen is about to be drawn again: output only goes to the log. */
    private repaintTimer: NodeJS.Timeout | undefined;
    /** Output kept back while a full-screen view is open. */
    private held: string[] | undefined;
    /** The wide layout is chosen, its screen, and what was printed since it opened. */
    private wide = false;
    private readonly full: FullScreen;
    private readonly since = new ScreenLog();
    private menuRows: string[] | undefined;
    /** A view has drawn over the wide layout, or its screen was left. */
    private covered = false;
    private drawTimer: NodeJS.Timeout | undefined;
    private prompt = '❯ ';
    private cursorAt = { row: 1, column: 1 };
    /** What the status line says on the left (mode, keys; `brief`: when room is short) and on the right (model, context…). */
    status: (brief: boolean) => string = () => '';
    statusRight: (room: number) => string = () => '';
    /** Rows shown under the input box instead of the status line (at most `rows`): suggestions, shortcuts. */
    panel: (rows: number) => string[] = () => [];
    /** Gray text shown in the empty box, for this many columns. */
    placeholder: (room: number) => string = () => '';
    /** Rows above the activity line: the agent's task list while it works. */
    todo: () => string[] = () => [];
    /** Rows above those (at most `rows`): the end of what a running command prints. */
    live: (rows: number, width: number) => string[] = () => [];
    /** The side panel of the wide layout, at most `rows` rows. */
    side: (rows: number, width: number) => string[] = () => [];
    /** The wide layout reads clicks and the wheel (the terminal then selects text with shift held). */
    mouse: () => boolean = () => true;

    constructor(
        private readonly out: NodeJS.WriteStream,
        private readonly err: NodeJS.WriteStream,
        private readonly paint: Paint,
        private readonly input: () => FooterInput,
    ) {
        this.full = new FullScreen(text => this.raw(text), () => ({ columns: this.columns, rows: this.rows }), this.log, paint, () => this.mouse());
    }

    get active(): boolean { return this.attached && this.suspended === 0; }

    /** The wide layout is on the screen. */
    get isWide(): boolean { return this.wide && this.full.active; }

    /** Change to the wide layout, or back to the compact one. */
    setWide(wide: boolean): void {
        if (wide === this.wide) { return; }
        if (!this.active) { this.wide = wide; return; }
        this.settleResize();
        this.unplace();
        this.wide = wide;
        this.place();
    }

    /** The side panel, where the terminal is wide enough for it. */
    get panelShown(): boolean { return this.isWide && this.full.panelColumns > 0; }
    get panelWanted(): boolean { return this.full.panel; }
    set panelWanted(shown: boolean) { this.full.panel = shown; if (this.isWide) { this.full.invalidate(); this.render(); } }

    /** Scroll the transcript of the wide layout (elsewhere the terminal does); false when there is nothing to do. */
    scroll(to: 'up' | 'down' | 'pageup' | 'pagedown' | 'end', rows = 3): boolean {
        if (!this.isWide) { return false; }
        const page = Math.max(1, this.visible - 2);
        if (to === 'end') { const moved = this.full.scrolledUp > 0; this.full.toEnd(); this.drawWide(); return moved; }
        const moved = this.full.scroll(to === 'up' ? rows : to === 'down' ? -rows : to === 'pageup' ? page : -page, this.visible);
        if (moved) { this.drawWide(); }
        return moved;
    }
    /** Rows of the transcript on the screen of the wide layout. */
    private visible = 10;

    /** The row of the side panel at this place of the screen (both count from 1), or undefined. */
    panelRow(x: number, y: number): number | undefined { return this.panelShown && x > this.full.width + 2 ? y - 1 : undefined; }

    /** The column is the panel's edge (the line between it and the transcript), give or take one. */
    panelEdge(x: number): boolean { return this.panelShown && Math.abs(x - (this.full.width + 2)) <= 1; }

    /** The panel's width changed: everything is laid out again, as after a change of size. */
    relayout(): void { this.full.invalidate(); this.onResize(); }

    private get rows(): number { return Math.max(FIXED_ROWS + 4, this.out.rows || 24); }

    /** The terminal's own width. In the wide layout, what prints to the streams is told the width of its column. */
    private get columns(): number { const known = this.widths.get(this.out); return (known ? known.own : this.out.columns) || 80; }
    private readonly widths = new Map<NodeJS.WriteStream, { own: number | undefined }>();
    private tellWidth(column: boolean): void {
        for (const stream of [this.out, this.err]) {
            const known = this.widths.get(stream);
            if (column && !known) {
                const width: { own: number | undefined } = { own: stream.columns };
                this.widths.set(stream, width);
                // Text is laid out for one column less than there are.
                Object.defineProperty(stream, 'columns', { configurable: true, enumerable: true, get: () => this.full.width + 1, set: (value: number) => { width.own = value; } });
            } else if (!column && known) {
                this.widths.delete(stream);
                Object.defineProperty(stream, 'columns', { configurable: true, enumerable: true, writable: true, value: known.own });
            }
        }
    }

    attach(): void {
        if (this.attached) { return; }
        this.attached = true;
        this.ownOut = this.out.write;
        this.ownErr = this.err.write;
        this.originalOut = this.out.write.bind(this.out) as Write;
        this.originalErr = this.err.write.bind(this.err) as Write;
        const intercept = (original: Write) => (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
            if (!this.active && !this.held) { return original(chunk, ...rest); }
            const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
            if (this.held) { this.held.push(text); } else { this.above(text); }
            const done = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
            done?.();
            return true;
        };
        this.out.write = intercept(this.originalOut) as typeof this.out.write;
        this.err.write = intercept(this.originalErr) as typeof this.err.write;
        this.out.on('resize', this.onResize);
        this.place();
    }

    detach(): void {
        if (!this.attached) { return; }
        this.settleResize();
        this.unplace();
        this.out.write = this.ownOut!;
        this.err.write = this.ownErr!;
        this.out.off('resize', this.onResize);
        this.attached = false;
        this.raw('\x1b[?25h');
    }

    /**
     * Hand the screen back (a picker draws with its own cursor movement); nestable. `hold`: what the
     * program prints meanwhile is kept, and printed on resume (a full-screen view covers the transcript).
     */
    suspend(hold = false): void {
        if (!this.attached) { return; }
        if (this.suspended++ === 0) {
            this.settleResize();
            if (!this.wide) { this.unplace(); }
            // A view or a menu is drawn on the wide layout's own screen; another program gets the terminal's.
            else if (!hold) { this.full.leave(); this.covered = true; }
        }
        if (hold) { this.held ??= []; }
    }

    resume(): void {
        if (!this.attached || this.suspended === 0) { return; }
        if (--this.suspended > 0) { return; }
        const held = this.held;
        this.held = undefined;
        this.menuRows = undefined;
        if (!this.wide) { this.place(); }
        else {
            this.full.enter();
            if (this.covered) { this.full.invalidate(); }
            this.covered = false;
        }
        if (held?.length) { this.above(held.join('')); }
        if (this.wide) { this.render(); }
    }

    /** The terminal itself, for what draws the whole screen while the footer is suspended. */
    get screen(): TerminalScreen {
        const footer = this;
        return {
            write: text => { this.covered = true; this.raw(text); },
            get columns() { return footer.columns; },
            get rows() { return footer.out.rows; },
            on: (event, listener) => { this.out.on(event, listener); },
            off: (event, listener) => { this.out.off(event, listener); },
        };
    }

    /** The terminal for menus: at the cursor below the transcript, or in place of the input box in the wide layout. */
    get menu(): TerminalScreen {
        if (!this.isWide) { return this.screen; }
        const footer = this;
        return {
            write: () => undefined,
            get columns() { return footer.full.width + 1; },
            get rows() { return footer.out.rows; },
            on: (event, listener) => { this.out.on(event, listener); },
            off: (event, listener) => { this.out.off(event, listener); },
            place: lines => { this.menuRows = lines; this.drawWide(); },
        };
    }

    /** Text already on the screen that belongs to the transcript (printed before the footer, or by a picker). */
    remember(text: string): void { this.record(text); }

    private record(text: string): void {
        if (this.isWide) { this.full.append(text); }
        if (this.wide) { this.since.append(text); }
        this.log.append(text);
    }

    /** Print to the transcript, also before the footer is there. */
    print(text: string): void {
        this.out.write(text);
        if (!this.attached) { this.log.append(text); }
    }

    /** Start what comes next after an empty line, unless there is one already. */
    gap(): void { if (!this.log.endsBlank) { this.above('\n'); } }

    /** Forget what was printed: other programs have written to the screen since (the shell, after Ctrl+Z). */
    forget(): void { if (!this.wide) { this.log.clear(); } }

    setPrompt(prompt: string): void { this.prompt = prompt; this.render(); }

    /** The spinner line shown above the input box, or undefined to leave it blank. */
    setActivity(line: string | undefined): void {
        if (line === this.activity) { return; }
        this.activity = line;
        this.render();
    }

    /** Write a terminal control sequence that does not print (a title, a progress state). */
    control(sequence: string): void {
        if (!this.attached) { this.out.write(sequence); return; }
        this.raw(sequence);
    }

    /** Clear the screen and scrollback, keep the footer at the bottom (Ctrl+L). */
    clearScreen(): void {
        if (!this.active) { return; }
        this.log.clear();
        clearTimeout(this.repaintTimer);
        this.repaintTimer = undefined;
        if (this.wide) { this.since.clear(); this.full.reset(); this.full.invalidate(); this.render(); return; }
        this.raw('\x1b[r\x1b[2J\x1b[3J\x1b[H' + SAVE);
        this.placed = false;
        this.height = 0;
        this.place();
    }

    /** Print text in the scrolling area above the footer (partial lines are fine). */
    above(text: string): void {
        if (this.held) { this.held.push(text); return; }
        if (!this.active) { this.raw(text); return; }
        this.record(text);
        if (this.repaintTimer) { return; }   // drawn with the rest of the screen in a moment
        if (this.wide) { this.drawTimer ??= setTimeout(() => this.drawWide(), 16); return; }
        // Back to where output left off, write, remember the new position, return to the input box.
        this.raw('\x1b[?25l' + RESTORE + text + SAVE);
        this.placeCursor();
    }

    render(): void {
        if (!this.active || !this.placed) { return; }
        if (this.wide) { this.drawWide(); return; }
        const total = this.rows;
        const { lines, cursor } = this.compose(Math.max(20, (this.out.columns || 80) - 1), total);
        this.reserve(lines.length);
        lines.length = Math.min(lines.length, this.height);
        const top = total - this.height + 1;
        let frame = '\x1b[?25l';
        lines.forEach((text, i) => { frame += `\x1b[${top + i};1H\x1b[2K${text}`; });
        this.raw(frame);
        this.cursorAt = { row: top + cursor.row, column: cursor.column + 1 };
        this.placeCursor();
    }

    /** The wide layout as it is now: with a menu, or the input box, at the bottom of the left column. */
    private drawWide(): void {
        clearTimeout(this.drawTimer);
        this.drawTimer = undefined;
        if (!this.isWide || (this.suspended && !this.menuRows)) { return; }
        const width = this.full.width;
        if (this.menuRows) {
            const bottom = [this.paint.gray('─'.repeat(width)), ...this.menuRows];
            this.visible = Math.max(1, this.rows - bottom.length);
            this.full.draw({ bottom, side: this.side });
            return;
        }
        const { lines, cursor } = this.compose(width, this.rows);
        this.visible = Math.max(1, this.rows - lines.length);
        this.full.draw({ bottom: lines, cursor, side: this.side });
    }

    /** The pinned rows for this many columns, and where the cursor stands in them. */
    private compose(width: number, total: number): { lines: string[]; cursor: { row: number; column: number } } {
        const p = this.paint;
        const { line, cursor } = this.input();
        const maxInput = Math.max(1, Math.min(10, Math.floor((total - FIXED_ROWS) / 3)));
        const layout = layoutInput(line, cursor, this.prompt, width, maxInput, p, this.placeholder(width - displayWidth(this.prompt)));
        const maxPanel = Math.max(1, Math.min(10, Math.floor(total / 3)));
        const panel = this.panel(maxPanel).slice(0, maxPanel).map(row => truncate(row, width));
        const rule = p.gray('─'.repeat(width));
        const bottom = panel.length ? panel : [this.statusLine(width)];
        // The task list takes what room is left, at most a quarter of the screen. The side panel has it already.
        const todo = this.panelShown ? [] : this.todo().slice(0, Math.max(0, Math.min(8, Math.floor(total / 4) - 1))).map(row => truncate(row, width));
        // What a running command prints takes the room the rest leaves, and never most of the screen.
        const spare = total - 6 - (todo.length + 3 + layout.rows.length + bottom.length);
        const live = this.live(Math.max(0, Math.min(6, Math.floor(total / 4), spare)), width);
        // In a very short terminal the panel rows go first; the input box always stays.
        const lines = [...live, ...todo, this.activity ? truncate(this.activity, width) : '', rule, ...layout.rows, rule, ...bottom];
        return { lines, cursor: { row: live.length + todo.length + 2 + layout.cursorRow, column: layout.cursorColumn } };
    }

    /** Left status, then the right one aligned to the edge when both fit. */
    private statusLine(width: number): string {
        // The model and the context matter more than the longer form of the hints.
        const all = displayWidth(this.statusRight(Infinity));
        const full = this.status(false);
        const left = displayWidth(full) + 2 + all <= width ? full : this.status(true);
        const right = this.statusRight(Math.max(0, width - displayWidth(left) - 2));
        const gap = width - displayWidth(left) - displayWidth(right);
        if (right && gap >= 2) { return left + ' '.repeat(gap) + right; }
        return truncate(left, width);
    }

    /** Put the visible cursor in the input box. */
    private placeCursor(): void {
        if (!this.placed) { return; }
        this.raw(`\x1b[${this.cursorAt.row};${this.cursorAt.column}H\x1b[?25h`);
    }

    /**
     * Make the footer `rows` tall. Growing scrolls the transcript up by the difference (the output
     * cursor keeps its text); shrinking gives the freed rows back to the transcript, blank.
     */
    private reserve(rows: number): void {
        const height = Math.min(rows, this.rows - 2);
        if (height === this.height) { return; }
        const total = this.rows;
        if (height > this.height) {
            const grow = height - this.height;
            // Newlines then back up from the output position: scrolls only as much as needed.
            this.raw(RESTORE + '\n'.repeat(grow) + `\x1b[${grow}A` + SAVE);
            this.raw(`\x1b[1;${total - height}r` + RESTORE + SAVE);
        } else {
            let clear = '';
            for (let row = total - this.height + 1; row <= total - height; row++) { clear += `\x1b[${row};1H\x1b[2K`; }
            this.raw(`\x1b[1;${total - height}r` + clear + RESTORE + SAVE);
        }
        this.height = height;
    }

    /** Reserve the bottom rows (scrolling the content up if needed), set the scroll region and draw. */
    private place(): void {
        if (this.wide) {
            this.since.clear();
            this.tellWidth(true);
            this.full.enter();
            this.placed = true;
            this.render();
            return;
        }
        const start = FIXED_ROWS + 1;
        // Newlines then back up: makes room under the output cursor without losing anything.
        this.raw('\n'.repeat(start) + `\x1b[${start}A` + SAVE);
        // Setting the region homes the cursor, so the output position is saved first and restored after.
        this.raw(`\x1b[1;${this.rows - start}r` + RESTORE + SAVE);
        this.height = start;
        this.placed = true;
        this.render();
    }

    /** Clear the footer rows, drop the scroll region and leave the cursor where output left off. */
    private unplace(): void {
        if (!this.placed) { return; }
        if (this.wide) {
            // Back to the terminal's own screen, where what was said meanwhile now goes.
            this.full.leave();
            this.tellWidth(false);
            this.placed = false;
            this.raw(this.since.all);
            return;
        }
        const total = this.rows;
        let frame = '';
        for (let row = total - this.height + 1; row <= total; row++) { frame += `\x1b[${row};1H\x1b[2K`; }
        this.raw(frame + '\x1b[r' + RESTORE);
        this.placed = false;
        this.height = 0;
    }

    private raw(text: string): void { (this.originalOut ?? this.out.write.bind(this.out))(text); }

    private readonly onResize = (): void => {
        if (!this.active) {
            this.covered = true;
            // A menu in the wide layout is part of the frame.
            if (this.menuRows) { this.full.invalidate(); this.drawWide(); }
            return;
        }
        // Nothing is drawn at the old positions any more.
        if (!this.wide) {
            this.placed = false;
            this.height = 0;
        }
        clearTimeout(this.repaintTimer);
        this.repaintTimer = setTimeout(() => this.repaint(), RESIZE_SETTLES_MS);
    };

    /** Draw the screen again now if a change of size is waiting for it. */
    private settleResize(): void { if (this.repaintTimer) { this.repaint(); } }

    /** Draw the screen again at its size now: the end of the transcript, with the footer under it. */
    private repaint(): void {
        clearTimeout(this.repaintTimer);
        this.repaintTimer = undefined;
        if (this.wide) { this.full.invalidate(); this.render(); return; }
        const total = this.rows;
        const height = FIXED_ROWS + 1;
        const area = total - height;
        const { text, rows } = this.log.tail(area, Math.max(20, this.out.columns || 80));
        // A transcript shorter than the screen: what the terminal showed above it goes to the scrollback, not away.
        let frame = `\x1b[?25l\x1b[r\x1b[${total};1H` + '\n'.repeat(Math.max(0, area - rows));
        for (let row = 1; row <= total; row++) { frame += `\x1b[${row};1H\x1b[2K`; }
        this.raw(frame + '\x1b[H' + text + '\x1b[0m' + SAVE + `\x1b[1;${area}r` + RESTORE + SAVE);
        this.height = height;
        this.placed = true;
        this.render();
    }
}
