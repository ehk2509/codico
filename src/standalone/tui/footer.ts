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
 */
import { Paint, displayWidth, truncate } from './ansi';

type Write = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

export interface FooterInput {
    /** The text being edited and the cursor position in it (readline's line and cursor). */
    line: string;
    cursor: number;
}

/** Rows around the input: activity, rule above, rule below, and one status (or panel) row at least. */
const FIXED_ROWS = 4;
const SAVE = '\x1b7';
const RESTORE = '\x1b8';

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
    private prompt = '❯ ';
    private cursorAt = { row: 1, column: 1 };
    /** What the status line says on the left (mode, keys) and on the right (model, context…). */
    status: () => string = () => '';
    statusRight: (room: number) => string = () => '';
    /** Rows shown under the input box instead of the status line: suggestions, shortcuts. */
    panel: () => string[] = () => [];
    /** Gray text shown in the empty box. */
    placeholder: () => string = () => '';
    /** Rows above the activity line: the agent's task list while it works. */
    todo: () => string[] = () => [];

    constructor(
        private readonly out: NodeJS.WriteStream,
        private readonly err: NodeJS.WriteStream,
        private readonly paint: Paint,
        private readonly input: () => FooterInput,
    ) { }

    get active(): boolean { return this.attached && this.suspended === 0; }

    private get rows(): number { return Math.max(FIXED_ROWS + 4, this.out.rows || 24); }

    attach(): void {
        if (this.attached) { return; }
        this.attached = true;
        this.ownOut = this.out.write;
        this.ownErr = this.err.write;
        this.originalOut = this.out.write.bind(this.out) as Write;
        this.originalErr = this.err.write.bind(this.err) as Write;
        const intercept = (original: Write) => (chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
            if (!this.active) { return original(chunk, ...rest); }
            this.above(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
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
        this.unplace();
        this.out.write = this.ownOut!;
        this.err.write = this.ownErr!;
        this.out.off('resize', this.onResize);
        this.attached = false;
        this.raw('\x1b[?25h');
    }

    /** Hand the screen back (a picker draws with its own cursor movement); nestable. */
    suspend(): void {
        if (!this.attached) { return; }
        if (this.suspended++ === 0) { this.unplace(); }
    }

    resume(): void {
        if (!this.attached || this.suspended === 0) { return; }
        if (--this.suspended === 0) { this.place(); }
    }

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
        this.raw('\x1b[r\x1b[2J\x1b[3J\x1b[H' + SAVE);
        this.placed = false;
        this.height = 0;
        this.place();
    }

    /** Print text in the scrolling area above the footer (partial lines are fine). */
    above(text: string): void {
        if (!this.active) { this.raw(text); return; }
        // Back to where output left off, write, remember the new position, return to the input box.
        this.raw('\x1b[?25l' + RESTORE + text + SAVE);
        this.placeCursor();
    }

    render(): void {
        if (!this.active || !this.placed) { return; }
        const width = Math.max(20, (this.out.columns || 80) - 1);
        const p = this.paint;
        const total = this.rows;
        const { line, cursor } = this.input();
        const maxInput = Math.max(1, Math.min(10, Math.floor((total - FIXED_ROWS) / 3)));
        const layout = layoutInput(line, cursor, this.prompt, width, maxInput, p, this.placeholder());
        const maxPanel = Math.max(1, Math.min(10, Math.floor(total / 3)));
        const panel = this.panel().slice(0, maxPanel).map(row => truncate(row, width));
        const rule = p.gray('─'.repeat(width));
        const bottom = panel.length ? panel : [this.statusLine(width)];
        // The task list takes what room is left, at most a quarter of the screen.
        const todo = this.todo().slice(0, Math.max(0, Math.min(8, Math.floor(total / 4) - 1))).map(row => truncate(row, width));
        // In a very short terminal the panel rows go first; the input box always stays.
        const lines = [...todo, this.activity ? truncate(this.activity, width) : '', rule, ...layout.rows, rule, ...bottom];
        this.reserve(lines.length);
        lines.length = Math.min(lines.length, this.height);
        const top = total - this.height + 1;
        let frame = '\x1b[?25l';
        lines.forEach((text, i) => { frame += `\x1b[${top + i};1H\x1b[2K${text}`; });
        this.raw(frame);
        this.cursorAt = { row: top + todo.length + 2 + layout.cursorRow, column: layout.cursorColumn + 1 };
        this.placeCursor();
    }

    /** Left status, then the right one aligned to the edge when both fit. */
    private statusLine(width: number): string {
        const left = this.status();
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
        const total = this.rows;
        let frame = '';
        for (let row = total - this.height + 1; row <= total; row++) { frame += `\x1b[${row};1H\x1b[2K`; }
        this.raw(frame + '\x1b[r' + RESTORE);
        this.placed = false;
        this.height = 0;
    }

    private raw(text: string): void { (this.originalOut ?? this.out.write.bind(this.out))(text); }

    private readonly onResize = (): void => {
        if (!this.active) { return; }
        // The old rows are meaningless at the new size: drop the region and place the footer again.
        this.raw('\x1b[r' + RESTORE);
        this.placed = false;
        this.height = 0;
        this.place();
    };
}
