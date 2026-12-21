/**
 * Changes in full screen: every file with its line numbers, the changed words marked, one column or two.
 * Files come from git's own diff (parseUnified) or from two texts (an approval).
 */
import { DiffHunk, DiffLine, diffHunks } from '../../lineDiff';
import { Paint, SYMBOLS, displayWidth, sanitize, truncate, wrapStyled } from './ansi';
import { highlightCode } from './markdown';
import type { PagerContent, PagerRow } from './pager';

export interface DiffFile {
    path: string;
    hunks: DiffHunk[];
    state?: 'new' | 'deleted';
    /** Shown instead of lines (a binary file, or a change no line shows). */
    note?: string;
}

/** The changes of one file, from its text before and after (undefined: it did not, or will not, exist). */
export function diffFile(path: string, before: string | undefined, after: string | undefined): DiffFile {
    const hunks = diffHunks(before ?? '', after ?? '');
    return {
        path, hunks, state: before === undefined ? 'new' : after === undefined ? 'deleted' : undefined,
        note: hunks.length || before === after ? undefined : 'Only line endings or the end of the file change.',
    };
}

/** git's unified diff as files with numbered lines. */
export function parseUnified(diff: string): DiffFile[] {
    const files: DiffFile[] = [];
    let file: DiffFile | undefined;
    let hunk: DiffHunk | undefined;
    let before = 0;
    let after = 0;
    const name = (text: string): string => text.replace(/\t$/, '').replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');
    for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
        if (line.startsWith('diff --git ')) {
            file = { path: name(/ (?:"b\/[^"]*"|b\/.*)$/.exec(line)?.[0].trim() ?? line.slice(11)), hunks: [] };
            files.push(file);
            hunk = undefined;
        } else if (!file) { continue; }
        else if (!hunk && line.startsWith('new file')) { file.state = 'new'; }
        else if (!hunk && line.startsWith('deleted file')) { file.state = 'deleted'; }
        else if (!hunk && /^(?:Binary files|GIT binary patch)/.test(line)) { file.note = 'A binary file: its content is not shown.'; }
        else if (!hunk && line.startsWith('+++ ') && !line.endsWith('/dev/null')) { file.path = name(line.slice(4)); }
        else if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
            const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)!;
            before = Number(at[1]) - 1;
            after = Number(at[2]) - 1;
            hunk = { lines: [] };
            file.hunks.push(hunk);
        } else if (hunk && (line[0] === '+' || line[0] === '-' || line[0] === ' ')) {
            const text = line.slice(1);
            hunk.lines.push(line[0] === '+' ? { kind: '+', text, after: ++after } : line[0] === '-' ? { kind: '-', text, before: ++before }
                : { kind: ' ', text, before: ++before, after: ++after });
        }
    }
    return files;
}

export const countChanges = (files: DiffFile[]): { added: number; removed: number } => {
    const lines = files.flatMap(file => file.hunks.flatMap(hunk => hunk.lines));
    return { added: lines.filter(line => line.kind === '+').length, removed: lines.filter(line => line.kind === '-').length };
};

/** The part that differs between two versions of a line, as [start, end) in each; undefined when most of it does. */
export function changedPart(before: string, after: string): { before: [number, number]; after: [number, number] } | undefined {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) { start++; }
    let end = 0;
    while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) { end++; }
    const kept = before.slice(0, start).trim().length + (end ? before.slice(-end).trim().length : 0);
    // Lines with little in common are different lines, not one that was edited.
    if (kept < Math.max(before.trim().length, after.trim().length) * 0.3) { return undefined; }
    return { before: [start, before.length - end], after: [start, after.length - end] };
}

interface Shown { line: DiffLine; mark?: [number, number] }

/** Removed lines next to the added ones that replace them. */
function pairs(lines: DiffLine[]): { left?: Shown; right?: Shown; first: boolean }[] {
    const out: { left?: Shown; right?: Shown; first: boolean }[] = [];
    for (let i = 0; i < lines.length;) {
        if (lines[i].kind === ' ') { out.push({ left: { line: lines[i] }, right: { line: lines[i] }, first: false }); i++; continue; }
        const removed: DiffLine[] = [];
        const added: DiffLine[] = [];
        while (lines[i]?.kind === '-') { removed.push(lines[i++]); }
        while (lines[i]?.kind === '+') { added.push(lines[i++]); }
        for (let j = 0; j < Math.max(removed.length, added.length); j++) {
            const part = removed[j] && added[j] ? changedPart(removed[j].text, added[j].text) : undefined;
            out.push({ left: removed[j] && { line: removed[j], mark: part?.before }, right: added[j] && { line: added[j], mark: part?.after }, first: j === 0 });
        }
    }
    return out;
}

export interface DiffViewOptions {
    paint: Paint;
    title: string;
    /** Opens a file in the editor; resolves with what to say about it. */
    edit?: (path: string) => string;
}

/** Two columns of code need this much room. */
const TWO_COLUMNS = 70;

export function diffView(files: DiffFile[], options: DiffViewOptions): PagerContent {
    const { paint: p } = options;
    const folded = new Set<number>();
    let split = false;
    let room = 0;
    const total = countChanges(files);

    /** A line's text in its colour, the changed part of it in reverse; tabs as spaces, nothing that moves the cursor. */
    const styled = ({ line, mark }: Shown): string => {
        const clean = (text: string): string => sanitize(text).replace(/\t/g, '    ');
        if (line.kind === ' ') { return highlightCode(clean(line.text), p); }
        const colour = line.kind === '+' ? p.green : p.red;
        if (!mark || mark[0] >= mark[1]) { return colour(clean(line.text)); }
        return colour(clean(line.text.slice(0, mark[0])) + p.inverse(clean(line.text.slice(mark[0], mark[1]))) + clean(line.text.slice(mark[1])));
    };
    const number = (value: number | undefined, width: number): string => p.gray((value === undefined ? '' : String(value)).padStart(width));
    const padded = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - displayWidth(text)));

    return {
        title: () => `${p.accent('●')} ${p.bold(options.title)} ${p.gray(`· ${files.length} file${files.length === 1 ? '' : 's'} ·`)} ${p.green('+' + total.added)} ${p.red('−' + total.removed)}`,
        rows(width, selected): PagerRow[] {
            const rows: PagerRow[] = [];
            room = width;
            files.forEach((file, index) => {
                // A new or deleted file has nothing to stand next to.
                const two = split && width >= TWO_COLUMNS && !file.state;
                const { added, removed } = countChanges([file]);
                const head = `${index === selected ? p.accent(SYMBOLS.here) : ' '}${folded.has(index) ? SYMBOLS.folded : SYMBOLS.open} ${p.bold(sanitize(file.path))}  ${added ? p.green('+' + added) + ' ' : ''}${removed ? p.red('−' + removed) + ' ' : ''}`
                    + (file.state ? p.gray(file.state === 'new' ? 'new file ' : 'deleted ') : '');
                if (rows.length) { rows.push({ text: '' }); }
                const fitted = truncate(head, width);
                rows.push({ text: fitted + p.gray('─'.repeat(Math.max(0, width - displayWidth(fitted)))), item: index });
                if (folded.has(index)) { return; }
                if (file.note) { rows.push({ text: p.gray('   ' + file.note) }); }
                const digits = Math.max(3, String(Math.max(0, ...file.hunks.flatMap(h => h.lines.map(l => Math.max(l.before ?? 0, l.after ?? 0))))).length);
                file.hunks.forEach((hunk, h) => {
                    if (h) { rows.push({ text: p.gray(' '.repeat(two ? digits + 1 : digits * 2 + 2) + SYMBOLS.gap) }); }
                    if (two) {
                        const side = Math.floor((width - 3) / 2);
                        const codeRoom = side - digits - 3;
                        for (const { left, right, first } of pairs(hunk.lines)) {
                            const cell = (shown: Shown | undefined, value: number | undefined): string[] => shown
                                ? wrapStyled(styled(shown), codeRoom, '', true).map((text, i) => `${number(i ? undefined : value, digits)} ${shown.line.kind === '+' ? p.green('+') : shown.line.kind === '-' ? p.red('−') : ' '} ${text}`) : [''];
                            const a = cell(left, left?.line.before);
                            const b = cell(right, right?.line.after);
                            for (let i = 0; i < Math.max(a.length, b.length); i++) { rows.push({ text: `${padded(a[i] ?? '', side)} ${p.gray('│')} ${b[i] ?? ''}`, section: first && i === 0 }); }
                        }
                        return;
                    }
                    const marks = new Map<DiffLine, [number, number] | undefined>();
                    for (const { left, right } of pairs(hunk.lines)) { if (left) { marks.set(left.line, left.mark); } if (right) { marks.set(right.line, right.mark); } }
                    hunk.lines.forEach((line, i) => {
                        const sign = line.kind === '+' ? p.green('+') : line.kind === '-' ? p.red('−') : ' ';
                        wrapStyled(styled({ line, mark: marks.get(line) }), Math.max(10, width - digits * 2 - 5), '', true).forEach((text, j) => rows.push({
                            text: `${number(j ? undefined : line.before, digits)} ${number(j ? undefined : line.after, digits)} ${sign} ${text}`,
                            section: j === 0 && line.kind !== ' ' && (hunk.lines[i - 1]?.kind ?? ' ') === ' ',
                        }));
                    });
                });
            });
            return rows;
        },
        hints: () => ['←→ changes', ...(files.length > 1 ? ['tab files'] : []), ...(files.every(file => file.state) ? [] : [split ? 's one column' : 's two columns']), ...(options.edit ? ['e editor'] : []), ...(files.length > 1 ? ['enter folds one'] : [])],
        key(text, key, selected) {
            if (key.ctrl || key.meta) { return undefined; }
            if (text === 's') {
                if (!split && room < TWO_COLUMNS) { return { notice: 'two columns need a wider terminal' }; }
                if (files.every(file => file.state)) { return { notice: 'only new or deleted files: nothing to put side by side' }; }
                split = !split;
                return 'changed';
            }
            if ((key.name === 'return' || key.name === 'enter') && files.length > 1) {
                if (selected === undefined) { return { notice: 'tab goes to a file, enter folds it' }; }
                if (!folded.delete(selected)) { folded.add(selected); }
                return 'changed';
            }
            if (text === 'e' && options.edit) { return { notice: options.edit(files[selected ?? 0]?.path ?? '') }; }
            return undefined;
        },
    };
}
