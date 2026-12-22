/**
 * Key routing for the interactive prompt. readline keeps doing ordinary line editing and history, but
 * every key reaches the router first, so the CLI can give keys its own meaning: new lines in a message,
 * pasted text kept as one message, suggestion lists, shortcuts. A handler that returns true consumes
 * the key; otherwise it goes on to readline.
 *
 * Pasted text: terminals that support bracketed paste mark it (paste-start / paste-end); for the others,
 * a Return followed by more keys in the same burst of input (the same tick: no person types that fast)
 * is taken as a line break inside the paste, not as "send".
 */

import { EventEmitter } from 'node:events';

export interface Key { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string }
export type KeyHandler = (text: string | undefined, key: Key) => boolean;
/** A click or a turn of the wheel, at a column and row that count from 1. */
/** `press` and `release` of the left button (a drag is one, then the other), `up` and `down` of the wheel. */
export interface MouseEvent { kind: 'press' | 'release' | 'up' | 'down'; x: number; y: number }

/** The part of readline's Interface the router edits: its line buffer and cursor. */
export interface EditableLine { line: string; cursor: number }

type Listener = (text: string | undefined, key: Key | undefined) => void;

interface KeySource {
    listeners(event: 'keypress'): Function[];
    removeListener(event: 'keypress', listener: Listener): unknown;
    on(event: 'keypress', listener: Listener): unknown;
}

/** Insert text at the cursor of a readline line. */
export function insertText(target: EditableLine, text: string): void {
    const line = target.line;
    target.line = line.slice(0, target.cursor) + text + line.slice(target.cursor);
    target.cursor += text.length;
}

/** Move the cursor to the line above (-1) or below (+1) in multi-line text, keeping the column. */
export function moveVertical(target: EditableLine, direction: -1 | 1): boolean {
    const text = target.line;
    const lines = text.split(/\r\n|\r|\n/);
    if (lines.length < 2) { return false; }
    const before = text.slice(0, target.cursor);
    const row = before.split(/\r\n|\r|\n/).length - 1;
    const column = before.length - Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) - 1;
    const goal = row + direction;
    if (goal < 0 || goal >= lines.length) { return false; }
    let offset = 0;
    const breaks = text.match(/\r\n|\r|\n/g) ?? [];
    for (let i = 0; i < goal; i++) { offset += lines[i].length + breaks[i].length; }
    target.cursor = offset + Math.min(column, lines[goal].length);
    return true;
}

export class KeyRouter {
    private readonly readlineListeners: Listener[];
    private readonly handlers: KeyHandler[] = [];
    private pasting = false;
    /** A Return waiting to see whether more keys of the same burst follow it. */
    private heldReturn: { text: string | undefined; key: Key } | undefined;
    /** Inside a burst that turned out to be pasted text: keys are inserted as typed, handlers skipped. */
    private inBurst = false;
    /** The last pasted key was a Return (so a Line Feed right after it is the same line break). */
    private lastWasReturn = false;
    private disposed = false;
    /** Where the text of the paste in progress starts in the line. */
    private pasteStart = 0;
    /** What the terminal is answering (ESC ] … BEL), while its characters come in. */
    private reply: string | undefined;
    private replyTimer: NodeJS.Timeout | undefined;
    /** A click or the wheel (ESC [ < … M), while its characters come in. */
    private pointer: string | undefined;
    /** The last piece of input was a key: not part of an answer, and not the mouse. */
    wasKey = true;
    /**
     * Every key a person pressed ('keypress'), and clicks and the wheel ('mouse'), for what reads them itself
     * (menus, approvals, full-screen views). The terminal's answers come in as input too: they are taken out,
     * or a menu would read them as choices.
     */
    readonly source = new EventEmitter();
    /** A click or the wheel, when nothing else has the screen. */
    mouse: (event: MouseEvent) => void = () => undefined;
    /** The terminal answered a question, such as its background colour. */
    answered: (reply: string) => void = () => undefined;
    /**
     * A menu, an approval or a full-screen view is open: it reads the keys itself. Checked when the key
     * arrives, so the Enter that closes a menu is not taken as an Enter in the box after it.
     */
    blocked: () => boolean = () => false;
    /** Text was pasted (marked as such by the terminal): it is in the line from `start` to `end`. */
    pasted: (start: number, end: number) => void = () => undefined;
    /** A paste without text: some terminals send one when the clipboard holds an image. */
    pastedNothing: () => void = () => undefined;

    constructor(private readonly input: KeySource, private readonly target: EditableLine, private readonly changed: () => void) {
        // Take readline's keypress listener off the input and call it ourselves, after the handlers.
        this.readlineListeners = input.listeners('keypress') as Listener[];
        for (const listener of this.readlineListeners) { input.removeListener('keypress', listener); }
        input.on('keypress', this.dispatch);
    }

    /** Add a handler; handlers run in the order they were added. */
    use(handler: KeyHandler): void { this.handlers.push(handler); }

    /** Insert text into the line being edited and redraw. */
    insert(text: string): void { insertText(this.target, text); this.changed(); }

    dispose(): void {
        if (this.disposed) { return; }
        this.disposed = true;
        this.input.removeListener('keypress', this.dispatch);
        for (const listener of this.readlineListeners) { this.input.on('keypress', listener); }
    }

    private readonly dispatch: Listener = (text, rawKey) => {
        const key = rawKey ?? {};
        this.wasKey = !this.readReply(key) && !this.readMouse(key);
        if (!this.wasKey) { return; }
        // Asked before the key is passed on: the one that closes a menu is still the menu's.
        const blocked = this.blocked();
        this.source.emit('keypress', text, key);
        if (blocked) { this.pasting = false; this.heldReturn = undefined; return; }
        if (key.name === 'paste-start') { this.pasting = true; this.lastWasReturn = false; this.pasteStart = this.target.cursor; return; }
        if (key.name === 'paste-end') {
            const wasPasting = this.pasting;
            this.pasting = false;
            if (wasPasting && this.target.cursor > this.pasteStart) { this.pasted(this.pasteStart, this.target.cursor); }
            else if (wasPasting) { this.pastedNothing(); }
            this.changed();
            return;
        }
        if (this.pasting) { this.typed(text, key); return; }
        if (this.heldReturn) {
            // A terminal that sends CR LF for Enter: the LF belongs to the same key press.
            if (key.name === 'enter' && text === '\n' && !this.inBurst) { return; }
            // More input in the same burst: the Return was a line break inside pasted text.
            this.heldReturn = undefined;
            this.insertText('\n');
            this.inBurst = true;
            setImmediate(() => { this.inBurst = false; this.changed(); });
        }
        if (this.inBurst) { this.typed(text, key); return; }
        if (key.name === 'return' && !key.meta && !key.ctrl) {
            const held = { text, key };
            this.heldReturn = held;
            setImmediate(() => {
                if (this.heldReturn !== held) { return; }
                this.heldReturn = undefined;
                this.route(held.text, held.key);
            });
            return;
        }
        this.route(text, key);
    };

    /** A click or the wheel, in pieces: true when this key was one of them. */
    private readMouse(key: Key): boolean {
        const sequence = key.sequence ?? '';
        if (this.pointer === undefined) {
            if (sequence !== '\x1b[<') { return false; }
            this.pointer = '';
            return true;
        }
        if (/^[\d;]$/.test(sequence) && this.pointer.length < 24) { this.pointer += sequence; return true; }
        const [button, x, y] = this.pointer.split(';').map(Number);
        this.pointer = undefined;
        if (sequence !== 'M' && sequence !== 'm') { return false; }
        // 64 and 65 are the wheel; the lowest bits 0 the left button; "m" lets it go.
        const kind = button >= 64 ? (button & 1 ? 'down' : 'up') : (button & 3) === 0 && !(button & 32) ? (sequence === 'M' ? 'press' : 'release') : undefined;
        if (!kind || button > 95) { return true; }
        const event: MouseEvent = { kind, x, y };
        if (this.blocked()) { this.source.emit('mouse', event); } else { this.mouse(event); }
        return true;
    }

    /** An answer of the terminal, in pieces: true when this key was one of them. */
    private readReply(key: Key): boolean {
        const sequence = key.sequence ?? '';
        if (this.reply === undefined) {
            if (sequence !== '\x1b]') { return false; }
            this.reply = '';
            // Alt+] sends the same start, with nothing after it.
            this.replyTimer = setTimeout(() => { this.reply = undefined; }, 60);
            return true;
        }
        const ended = sequence === '\x07' || sequence === '\x1b\\';
        if (!ended && this.reply.length < 200) { this.reply += sequence; return true; }
        const reply = this.reply;
        this.reply = undefined;
        clearTimeout(this.replyTimer);
        if (ended) { this.answered(reply); }
        return true;
    }

    /** Pasted (or burst) input: line breaks and tabs become text; everything else is typed as usual. */
    private typed(text: string | undefined, key: Key): void {
        const lineFeedAfterReturn = key.name === 'enter' && this.lastWasReturn;
        this.lastWasReturn = key.name === 'return';
        // CR LF (Windows line endings) is one line break, not two.
        if (lineFeedAfterReturn) { return; }
        if (key.name === 'return' || key.name === 'enter') { this.insertText('\n'); return; }
        if (key.name === 'tab') { this.insertText('\t'); return; }
        this.forward(text, key);
    }

    private route(text: string | undefined, key: Key): void {
        for (const handler of this.handlers) {
            if (handler(text, key)) { return; }
        }
        this.forward(text, key);
    }

    private insertText(text: string): void { insertText(this.target, text); }

    private forward(text: string | undefined, key: Key): void {
        for (const listener of this.readlineListeners) { listener.call(this.input, text, key); }
    }
}
