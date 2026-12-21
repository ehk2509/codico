/** The welcome screen: the name, what runs and where, and the few keys to start with. It adapts to the width. */
import { Paint, SYMBOLS, displayWidth, flowItems, truncate, wrapNotice } from './ansi';

/** The name in two rows of blocks. */
const NAME = ['█▀▀ █▀█ █▀▄ █ █▀▀ █▀█', '█▄▄ █▄█ █▄▀ █ █▄▄ █▄█'];
const NAME_WIDTH = NAME[0].length;

export interface WelcomeFacts {
    version: string;
    model: string;
    /** The model runs on this computer. */
    local: boolean;
    /** Its name, and what it means where there is room. */
    mode: [string, string];
    /** Changes happen without asking: said so that it stands out. */
    auto: boolean;
    folder: string;
    /** Continuing a saved conversation. */
    resumed: boolean;
}

/** Room for the large name next to something, and glyphs to draw it with. */
const large = (width: number): boolean => width >= 60 && SYMBOLS.dot === '●';

/** A folder in at most `width` columns: the end of its path says which one it is. */
export function shortFolder(folder: string, width: number): string {
    if (displayWidth(folder) <= width) { return folder; }
    const parts = folder.split(/(?=[\\/])/);
    while (parts.length > 1 && displayWidth(parts.join('')) > width - 1) { parts.shift(); }
    return truncate('…' + parts.join(''), width);
}

/** What runs, how, and where, each in at most `width` columns. */
function facts(p: Paint, f: WelcomeFacts, width: number): string[] {
    const where = f.local ? ' on this computer' : '';
    const mode = [f.mode.join(': '), `${f.mode[0]} mode`].find(text => displayWidth(text) <= width) ?? f.mode[0];
    return [p.bold(truncate(f.model, width)) + (displayWidth(f.model + where) <= width ? p.gray(where) : ''), f.auto ? p.yellow(mode) : mode,
        p.gray(shortFolder(f.folder, width)), ...(f.resumed ? [p.gray('continuing a conversation')] : [])];
}

/** The name and version alone, above the questions a start may ask. */
export function welcomeName(p: Paint, version: string, width: number): string {
    if (!large(width)) { return `\n${p.accent('✻')} ${p.bold('Codico')} ${p.gray('v' + version)}\n\n`; }
    return `\n  ${p.gradient(NAME[0])}\n  ${p.gradient(NAME[1])}  ${p.gray('v' + version)}\n\n`;
}

/** What the session runs with: beside the name, or on its own after the questions (`named`: the name is on the screen already). */
export function welcome(p: Paint, f: WelcomeFacts, width: number, named: boolean): string {
    const keys = ([['/', 'commands'], ['@', 'files'], ['?', 'shortcuts']] as const).map(([key, what]) => `${p.accent(key)} ${p.gray(what)}`).join(p.gray(' · '));
    const tip = wrapNotice(flowItems(['Say what you want done, in plain words.', keys], '  ', width - 1, '  '), width - 1) + '\n';
    if (named || !large(width)) {
        const lines = facts(p, f, width - 3);
        const title = named ? '' : `\n${p.accent('✻')} ${p.bold('Codico')} ${p.gray('v' + f.version)}\n`;
        const joined = '  ' + lines.join(p.gray(' · '));
        return title + (displayWidth(joined) < width ? joined + '\n' : lines.map(line => '  ' + line + '\n').join('')) + tip + '\n';
    }
    const beside = [`${p.gray('v' + f.version)}`, ...facts(p, f, width - NAME_WIDTH - 6)];
    const rows = Math.max(NAME.length, beside.length);
    let out = '\n';
    for (let i = 0; i < rows; i++) {
        const name = NAME[i] ? p.gradient(NAME[i]) : ' '.repeat(NAME_WIDTH);
        out += `  ${name}   ${beside[i] ?? ''}`.trimEnd() + '\n';
    }
    return out + '\n' + tip + '\n';
}

/**
 * Pairs (a key and what it does) in as many columns as fit, each as wide as its own widest entry; at most
 * `rows` rows, and what has no room is left to `more`.
 */
export function keyColumns(p: Paint, items: [string, string][], width: number, rows: number, more: string): string[] {
    const pad = (text: string, size: number): string => text + ' '.repeat(Math.max(0, size - displayWidth(text)));
    const layout = (shown: [string, string][], columns: number): { cells: [string, string][][]; widths: [number, number][]; total: number } => {
        const height = Math.ceil(shown.length / columns);
        const cells = Array.from({ length: columns }, (_, c) => shown.slice(c * height, (c + 1) * height)).filter(cell => cell.length);
        const widths = cells.map((cell): [number, number] => [Math.max(...cell.map(([key]) => displayWidth(key))) + 2, Math.max(...cell.map(([, what]) => displayWidth(what))) + 3]);
        return { cells, widths, total: widths.reduce((sum, [a, b]) => sum + a + b, 0) - 1 };
    };
    for (let columns = 4; columns >= 1; columns--) {
        const all = columns * rows >= items.length;
        const shown = all ? items : items.slice(0, columns * Math.max(1, rows - 1));
        const { cells, widths, total } = layout(shown, columns);
        if (total > width && columns > 1) { continue; }
        const lines = cells[0].map((_, row) => '  ' + cells.map((cell, c) => cell[row] ? p.accent(pad(cell[row][0], widths[c][0])) + p.gray(pad(cell[row][1], widths[c][1])) : '').join('').trimEnd());
        return all ? lines : [...lines, p.gray('  ' + more)];
    }
    return [];
}
