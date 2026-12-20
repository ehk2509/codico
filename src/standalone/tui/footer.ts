/**
 * A Claude Code-style input area pinned to the bottom of the terminal: an activity line (the
 * spinner), the input box and a status line. Everything the program prints appears above it, so the
 * user can type at any time, including while the agent works.
 *
 * It uses a scroll region (DECSTBM): only the rows above the footer scroll, and the footer is drawn at
 * fixed rows below them. Output is written at the saved output cursor (DECSC/DECRC) and never makes
 * the footer move, so nothing has to be erased and redrawn as text scrolls. (Erasing and redrawing a
 * footer under scrolling text is mis-rendered by Windows' ConPTY, which batches screen updates.)
 * Programs that draw with cursor movement of their own (the pickers) suspend the footer.
 */
import { Paint, displayWidth, truncate } from './ansi';

type Write = (chunk: string | Uint8Array, ...rest: unknown[]) => boolean;

export interface FooterInput {
    /** The text being edited and the cursor position in it (readline's line and cursor). */
    line: string;
    cursor: number;
}

/** Rows the footer occupies: activity, rule, input, rule, status. */
const HEIGHT = 5;
const SAVE = '\x1b7';
const RESTORE = '\x1b8';

export class Footer {
    private attached = false;
    private suspended = 0;
    /** The scroll region is set and the footer rows are reserved. */
    private placed = false;
    private originalOut: Write | undefined;
    private originalErr: Write | undefined;
    /** The streams' own write functions, put back exactly as they were on detach. */
    private ownOut: NodeJS.WriteStream['write'] | undefined;
    private ownErr: NodeJS.WriteStream['write'] | undefined;
    private activity: string | undefined;
    private prompt = '❯ ';
    /** What the status line says (mode, hints); refreshed on every draw. */
    status: () => string = () => '';

    constructor(
        private readonly out: NodeJS.WriteStream,
        private readonly err: NodeJS.WriteStream,
        private readonly paint: Paint,
        private readonly input: () => FooterInput,
    ) { }

    get active(): boolean { return this.attached && this.suspended === 0; }

    private get rows(): number { return Math.max(HEIGHT + 3, this.out.rows || 24); }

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
        const top = this.rows - HEIGHT + 1;
        const rule = p.gray('─'.repeat(width));
        const status = this.status();
        const lines = [this.activity ? truncate(this.activity, width) : '', rule, this.inputText(width).text, rule, status ? truncate(status, width) : ''];
        let frame = '\x1b[?25l';
        lines.forEach((line, i) => { frame += `\x1b[${top + i};1H\x1b[2K${line}`; });
        this.raw(frame);
        this.placeCursor();
    }

    /** The prompt and input as shown (scrolled sideways so the cursor stays visible) and the cursor column. */
    private inputText(width: number): { text: string; column: number } {
        const { line, cursor } = this.input();
        const promptWidth = displayWidth(this.prompt);
        const room = Math.max(10, width - promptWidth);
        let start = 0;
        while (start < cursor && displayWidth(line.slice(start, cursor)) > room - 1) { start++; }
        let shown = line.slice(start);
        while (displayWidth(shown) > room) { shown = shown.slice(0, -1); }
        const text = this.prompt + (start > 0 ? this.paint.gray('…') + shown.slice(1) : shown);
        return { text, column: promptWidth + displayWidth(line.slice(start, cursor)) };
    }

    /** Put the visible cursor in the input box. */
    private placeCursor(): void {
        if (!this.placed) { return; }
        const width = Math.max(20, (this.out.columns || 80) - 1);
        const row = this.rows - HEIGHT + 3;
        const { column } = this.inputText(width);
        this.raw(`\x1b[${row};${column + 1}H\x1b[?25h`);
    }

    /** Reserve the bottom rows (scrolling the content up if needed), set the scroll region and draw. */
    private place(): void {
        const bottom = this.rows - HEIGHT;
        // Newlines then back up: makes room under the output cursor without losing anything.
        this.raw('\n'.repeat(HEIGHT) + `\x1b[${HEIGHT}A` + SAVE);
        // Setting the region homes the cursor, so the output position is saved first and restored after.
        this.raw(`\x1b[1;${bottom}r` + RESTORE + SAVE);
        this.placed = true;
        this.render();
    }

    /** Clear the footer rows, drop the scroll region and leave the cursor where output left off. */
    private unplace(): void {
        if (!this.placed) { return; }
        const top = this.rows - HEIGHT + 1;
        let frame = '';
        for (let row = top; row <= this.rows; row++) { frame += `\x1b[${row};1H\x1b[2K`; }
        this.raw(frame + '\x1b[r' + RESTORE);
        this.placed = false;
    }

    private raw(text: string): void { (this.originalOut ?? this.out.write.bind(this.out))(text); }

    private readonly onResize = (): void => {
        if (!this.active) { return; }
        // The old rows are meaningless at the new size: drop the region and place the footer again.
        this.raw('\x1b[r' + RESTORE);
        this.placed = false;
        this.place();
    };
}
