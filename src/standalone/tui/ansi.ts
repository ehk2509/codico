/** Minimal, dependency-free terminal styling. Honors NO_COLOR, FORCE_COLOR and non-TTY output. */
import { ThemeColor, currentTheme, nearest256, rgb, themeColor } from './theme';

export interface ColorSupport { enabled: boolean }

export function detectColor(stream: { isTTY?: boolean } = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
    if ('NO_COLOR' in env && env.NO_COLOR !== '') { return false; }
    if (env.FORCE_COLOR !== undefined) { return env.FORCE_COLOR !== '0' && env.FORCE_COLOR !== 'false'; }
    if (env.TERM === 'dumb') { return false; }
    return !!stream.isTTY;
}

const CODES = {
    reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], inverse: [7, 27],
    red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39], cyan: [36, 39], gray: [90, 39],
    brightRed: [91, 39], brightGreen: [92, 39], brightYellow: [93, 39], brightBlue: [94, 39], brightMagenta: [95, 39], brightCyan: [96, 39],
    bgRed: [41, 49], bgGreen: [42, 49], bgGray: [100, 49],
} as const;

export type StyleName = keyof typeof CODES;
export type Paint = { [K in StyleName]: (text: string) => string } & {
    enabled: boolean;
    accent: (text: string) => string;
    /** Text in the theme's own colours from left to right (the name on the welcome screen). */
    gradient: (text: string) => string;
};

/** How many colours this terminal shows. Windows Terminal and VS Code show all without setting COLORTERM. */
function colorDepth(env: NodeJS.ProcessEnv = process.env): 'full' | '256' | '16' {
    if (/truecolor|24bit/i.test(env.COLORTERM ?? '') || env.WT_SESSION || env.ConEmuANSI ||
        ['vscode', 'iTerm.app', 'WezTerm', 'ghostty'].includes(env.TERM_PROGRAM ?? '')) { return 'full'; }
    return /256/.test(env.TERM ?? '') ? '256' : '16';
}

const THEMED: Partial<Record<StyleName, ThemeColor>> = { red: 'red', green: 'green', yellow: 'yellow', cyan: 'cyan', magenta: 'magenta', gray: 'gray' };

/** Styling functions; the colours follow the theme in use when they are called, so a new theme applies at once. */
export function painter(enabled: boolean): Paint {
    const paint = { enabled } as Paint;
    const depth = colorDepth();
    const foreground = (hex: string): string => {
        const [r, g, b] = rgb(hex);
        return depth === 'full' ? `38;2;${r};${g};${b}` : `38;5;${nearest256(hex)}`;
    };
    const themed = (color: ThemeColor, own: readonly [number, number]) => (text: string): string => {
        const theme = currentTheme();
        // Without colours, what is secondary is dim and what stands out is bold.
        if (theme.plain) { return color === 'gray' ? `\x1b[2m${text}\x1b[22m` : color === 'accent' ? `\x1b[1m${text}\x1b[22m` : text; }
        const hex = depth === '16' ? undefined : themeColor(color);
        return `\x1b[${hex ? foreground(hex) : own[0]}m${text}\x1b[39m`;
    };
    for (const [name, [open, close]] of Object.entries(CODES) as [StyleName, readonly [number, number]][]) {
        const color = THEMED[name];
        paint[name] = !enabled ? (text: string) => text : color ? themed(color, [open, close])
            : (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;
    }
    paint.accent = enabled ? themed('accent', CODES.brightBlue) : (text: string) => text;
    paint.gradient = (text: string): string => {
        const stops = currentTheme().name;
        if (!enabled || depth === '16' || !stops) { return enabled ? paint.bold(paint.accent(text)) : text; }
        const colors = stops.map(rgb);
        const chars = [...text];
        return chars.map((char, i) => {
            if (char === ' ') { return char; }
            const at = chars.length > 1 ? i / (chars.length - 1) * 2 : 0;
            const from = Math.min(1, Math.floor(at));
            const mixed = [0, 1, 2].map(c => Math.round(colors[from][c] + (colors[from + 1][c] - colors[from][c]) * (at - from)));
            return `\x1b[${foreground('#' + mixed.map(v => v.toString(16).padStart(2, '0')).join(''))}m${char}`;
        }).join('') + '\x1b[39m';
    };
    return paint;
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9:;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string { return text.replace(ANSI_PATTERN, ''); }

/** Columns one character takes: wide (CJK, emoji) ones two, combining and control ones none. */
function charWidth(char: string): number {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || (code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) { return 0; }
    return (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xff60) || (code >= 0x1f300 && code <= 0x1faff))) ? 2 : 1;
}

/** Display width, counting common wide (CJK/emoji) code points as two columns. */
export function displayWidth(text: string): number {
    let width = 0;
    for (const char of stripAnsi(text)) { width += charWidth(char); }
    return width;
}

/** Cut plain text (no styling) into pieces of at most `width` columns; an empty line gives one empty piece. */
export function cutColumns(text: string, width: number): string[] {
    const parts: string[] = [];
    let current = '';
    let used = 0;
    for (const char of text) {
        const columns = charWidth(char);
        if (used + columns > width && current) { parts.push(current); current = ''; used = 0; }
        current += char;
        used += columns;
    }
    parts.push(current);
    return parts;
}

/** One piece of styled text: a colour or link sequence, or a character. */
// eslint-disable-next-line no-control-regex
const PIECE = /\x1b\[[0-9;:]*m|\x1b\]8;[^\x07]*\x07|[\s\S]/gu;

/** The colours, styles and link that are open at a point of styled text, so that it can be cut there. */
export class OpenStyles {
    private color = '';
    private back = '';
    private styles: string[] = [];
    private link = '';

    /** Take in a colour or link sequence; other text changes nothing. */
    read(piece: string): void {
        if (piece.startsWith('\x1b]8;')) { this.link = piece === '\x1b]8;;\x07' ? '' : piece; return; }
        const sgr = /^\x1b\[([0-9;:]*)m$/.exec(piece);
        if (!sgr) { return; }
        const codes = sgr[1].split(/[;:]/);
        for (let i = 0; i < codes.length; i++) {
            const code = Number(codes[i] || 0);
            // 38 and 48 bring the colour's own numbers along: 5;n or 2;r;g;b.
            const more = code === 38 || code === 48 ? (codes[i + 1] === '5' ? 2 : 4) : 0;
            const whole = codes.slice(i, i + more + 1).join(';');
            if (code === 0) { this.color = this.back = ''; this.styles = []; }
            else if ((code >= 30 && code <= 38) || (code >= 90 && code <= 97)) { this.color = whole; }
            else if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) { this.back = whole; }
            else if (code === 39) { this.color = ''; }
            else if (code === 49) { this.back = ''; }
            else if (code >= 1 && code <= 9) { if (!this.styles.includes(whole)) { this.styles.push(whole); } }
            else if (code === 22) { this.styles = this.styles.filter(style => style !== '1' && style !== '2'); }
            else if (code >= 23 && code <= 29) { this.styles = this.styles.filter(style => style !== String(code - 20)); }
            i += more;
        }
    }

    /** What opens them again, and what closes them. */
    get start(): string {
        const codes = [...this.styles, this.color, this.back].filter(Boolean);
        return this.link + (codes.length ? `\x1b[${codes.join(';')}m` : '');
    }
    get end(): string { return (this.styles.length || this.color || this.back ? '\x1b[0m' : '') + (this.link ? '\x1b]8;;\x07' : ''); }
}

/** The colour and link sequences of styled text, one after the other. */
// eslint-disable-next-line no-control-regex
export const styleSequences = (text: string): string[] => text.match(/\x1b\[[0-9;:]*m|\x1b\]8;[^\x07]*\x07/g) ?? [];

/**
 * Cut styled text into rows of at most `width` columns, at spaces where it can. Rows after the first start
 * with `indent`. A colour or link that goes on over a cut is closed on the row and opened again on the next.
 * `exact`: cut anywhere and keep every space (code).
 */
export function wrapStyled(text: string, width: number, indent = '', exact = false): string[] {
    if (displayWidth(text) <= width) { return [text]; }
    const pieces = text.match(PIECE) ?? [];
    const rows: string[] = [];
    const lead = displayWidth(indent) < width / 2 ? indent : '';
    let row: { text: string; width: number }[] = [];
    let used = 0;
    const open = new OpenStyles();
    const flush = (items: { text: string; width: number }[]): void => {
        const start = (rows.length ? lead : '') + open.start;
        for (const item of items) { if (!item.width) { open.read(item.text); } }
        rows.push(start + items.map(item => item.text).join('') + open.end);
    };
    for (const piece of pieces) {
        const columns = piece.startsWith('\x1b') ? 0 : charWidth(piece);
        const room = rows.length ? width - displayWidth(lead) : width;
        if (used + columns > room && row.length) {
            // Back to the last space, unless the word alone is longer than the row or the cut falls on a space.
            let cut = row.length;
            if (piece !== ' ' && !exact) { for (let i = row.length - 1; i > 0; i--) { if (row[i].text === ' ') { cut = i + 1; break; } } }
            const before = row.slice(0, cut);
            const textBefore = before.map(item => item.text).join('');
            if (cut < row.length && !stripAnsi(textBefore).trim()) { cut = row.length; }
            const rest = row.slice(cut);
            const kept = row.slice(0, cut);
            while (!exact && kept.length && kept[kept.length - 1].text === ' ') { kept.pop(); }
            flush(kept);
            row = rest;
            used = rest.reduce((sum, item) => sum + item.width, 0);
            if (piece === ' ' && !row.length && !exact) { continue; }
        }
        row.push({ text: piece, width: columns });
        used += columns;
    }
    if (row.some(item => item.width)) { flush(row); }
    return rows;
}

/** A notice of one or more lines, wrapped at words, each continued under its own first word. */
export function wrapNotice(text: string, width: number): string {
    return text.split('\n').map(line => {
        const lead = /^ */.exec(stripAnsi(line))![0];
        return wrapStyled(line, width, lead).join('\n');
    }).join('\n');
}

/** Items on as few lines as fit the width, never cut inside an item (key hints, counts). */
export function flowItems(items: string[], separator: string, width: number, indent = ''): string {
    const lines: string[] = [];
    let current = '';
    for (const item of items) {
        const next = current ? current + separator + item : indent + item;
        if (current && displayWidth(next) > width) { lines.push(current); current = indent + item; } else { current = next; }
    }
    if (current) { lines.push(current); }
    return lines.join('\n');
}

export function terminalWidth(stream: { columns?: number } = process.stdout): number {
    return Math.max(40, Math.min(stream.columns || 100, 160));
}

/** Trim to a display width with an ellipsis; styling is dropped from truncated text. */
export function truncate(text: string, width: number): string {
    if (displayWidth(text) <= width) { return text; }
    let out = '';
    for (const char of stripAnsi(text)) {
        if (displayWidth(out + char) > width - 1) { break; }
        out += char;
    }
    return out + '…';
}

/** A path in at most `width` columns: its end says which one it is. */
export function shortPath(file: string, width: number): string {
    if (displayWidth(file) <= width) { return file; }
    const parts = file.split(/(?=[\\/])/);
    while (parts.length > 1 && displayWidth(parts.join('')) > width - 1) { parts.shift(); }
    return truncate('…' + parts.join(''), width);
}

/**
 * A clickable link (OSC 8) around text; terminals without links show the text alone. Ended with BEL,
 * so stripAnsi (and the width count) see only the text.
 */
export function hyperlink(text: string, url: string | undefined): string {
    if (!url || /[\x00-\x1f\x7f]/.test(url)) { return text; }
    return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

/** Neutralize terminal control sequences in untrusted output (model text, tool results). */
export function sanitize(text: string): string {
    // eslint-disable-next-line no-control-regex
    return stripAnsi(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\r(?!\n)/g, '');
}

export const SYMBOLS = process.platform === 'win32' && !process.env.WT_SESSION && !process.env.TERM_PROGRAM
    ? { dot: '*', branch: '`-', check: 'v', cross: 'x', arrow: '>', bar: '|', spinner: ['-', '\\', '|', '/'], prompt: '>', folded: '+', open: '-', here: '>', star: '*', gap: '...' }
    : { dot: '●', branch: '⎿', check: '✓', cross: '✗', arrow: '›', bar: '│', spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'], prompt: '❯', folded: '▸', open: '▾', here: '▌', star: '★', gap: '⋯' };
