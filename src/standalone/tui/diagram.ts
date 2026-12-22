/**
 * Mermaid diagrams drawn in the terminal, as an answer shows them: flowcharts (graph or flowchart, top to
 * bottom or left to right) and sequence diagrams. Other kinds, and diagrams too large or too wide for the
 * screen, are left as their code.
 */
import { Paint, displayWidth } from './ansi';

const UP = 1, DOWN = 2, LEFT = 4, RIGHT = 8;
const LINES: Record<number, string> = {
    [UP]: '│', [DOWN]: '│', [UP | DOWN]: '│', [LEFT]: '─', [RIGHT]: '─', [LEFT | RIGHT]: '─',
    [DOWN | RIGHT]: '┌', [DOWN | LEFT]: '┐', [UP | RIGHT]: '└', [UP | LEFT]: '┘',
    [UP | DOWN | RIGHT]: '├', [UP | DOWN | LEFT]: '┤', [DOWN | LEFT | RIGHT]: '┬', [UP | LEFT | RIGHT]: '┴', [UP | DOWN | LEFT | RIGHT]: '┼',
};

type Style = 'line' | 'box' | 'text' | 'arrow' | 'note' | 'label';

/** Cells of text: lines join where they meet; characters and text go over them. */
class Canvas {
    private readonly cells: { mask: number; ch?: string; style: Style; wide?: boolean }[][] = [];

    private cell(x: number, y: number): { mask: number; ch?: string; style: Style; wide?: boolean } {
        while (this.cells.length <= y) { this.cells.push([]); }
        const row = this.cells[y];
        while (row.length <= x) { row.push({ mask: 0, style: 'line' }); }
        return row[x];
    }

    free(x: number, y: number, length: number): boolean {
        for (let i = 0; i < length; i++) { const cell = this.cells[y]?.[x + i]; if (cell && (cell.mask || cell.ch)) { return false; } }
        return true;
    }

    join(x: number, y: number, mask: number, style: Style = 'line'): void {
        if (x < 0 || y < 0) { return; }
        const cell = this.cell(x, y);
        cell.mask |= mask;
        if (!cell.ch) { cell.style = style; }
    }

    put(x: number, y: number, ch: string, style: Style): void {
        if (x < 0 || y < 0) { return; }
        Object.assign(this.cell(x, y), { ch, style });
    }

    /** Text from x; a wide character takes the next cell too. */
    text(x: number, y: number, text: string, style: Style = 'text'): void {
        let at = x;
        for (const ch of text) {
            const width = displayWidth(ch);
            this.put(at, y, ch, style);
            if (width === 2) { Object.assign(this.cell(at + 1, y), { ch: '', style, wide: true }); }
            at += Math.max(1, width);
        }
    }

    vline(x: number, from: number, to: number, style: Style = 'line'): void {
        const [a, b] = from <= to ? [from, to] : [to, from];
        for (let y = a; y <= b; y++) { this.join(x, y, (y > a ? UP : 0) | (y < b ? DOWN : 0), style); }
    }

    hline(y: number, from: number, to: number, style: Style = 'line'): void {
        const [a, b] = from <= to ? [from, to] : [to, from];
        for (let x = a; x <= b; x++) { this.join(x, y, (x > a ? LEFT : 0) | (x < b ? RIGHT : 0), style); }
    }

    box(x: number, y: number, width: number, lines: string[], rounded: boolean, style: Style = 'box'): void {
        const bottom = y + lines.length + 1;
        this.hline(y, x, x + width - 1, style);
        this.hline(bottom, x, x + width - 1, style);
        this.vline(x, y, bottom, style);
        this.vline(x + width - 1, y, bottom, style);
        if (rounded) {
            this.put(x, y, '╭', style); this.put(x + width - 1, y, '╮', style);
            this.put(x, bottom, '╰', style); this.put(x + width - 1, bottom, '╯', style);
        }
        lines.forEach((line, i) => this.text(x + 1 + Math.floor((width - 2 - displayWidth(line)) / 2), y + 1 + i, line, 'text'));
    }

    get width(): number { return Math.max(0, ...this.cells.map(row => row.length)); }

    rows(paint: Paint): string[] {
        const colour: Record<Style, (text: string) => string> = { line: paint.gray, box: paint.cyan, text: text => text, arrow: paint.accent, note: paint.yellow, label: paint.gray };
        return this.cells.map(row => {
            let out = '';
            let run = '';
            let style: Style | undefined;
            for (const cell of row) {
                if (cell.wide) { continue; }
                const ch = cell.ch ?? (cell.mask ? LINES[cell.mask] ?? '┼' : ' ');
                const next = ch === ' ' ? 'text' : cell.style;
                if (next !== style) { out += style ? colour[style](run) : run; run = ''; style = next; }
                run += ch;
            }
            return (out + (style ? colour[style](run) : run)).replace(/\s+$/, '');
        });
    }
}

/** A diagram's text, as lines of at most `most` columns (`<br>` breaks a line). */
function labelLines(text: string, most = 26): string[] {
    const clean = text.replace(/^"(.*)"$/s, '$1').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`/g, '');
    const lines: string[] = [];
    for (const part of clean.split(/<br\s*\/?>|\\n/i)) {
        let line = '';
        for (const word of part.trim().split(/\s+/)) {
            if (line && displayWidth(line + ' ' + word) > most) { lines.push(line); line = word; } else { line = line ? `${line} ${word}` : word; }
        }
        if (line || !lines.length) { lines.push(line); }
    }
    return lines.slice(0, 4);
}

// ─── Flowcharts ─────────────────────────────────────────────────────────────

interface FlowNode { id: string; lines: string[]; shape: 'box' | 'round' | 'decision' }
interface FlowEdge { from: string; to: string; label?: string }

const SHAPES: [string, string, FlowNode['shape']][] = [
    ['([', '])', 'round'], ['((', '))', 'round'], ['[(', ')]', 'box'], ['[[', ']]', 'box'], ['{{', '}}', 'decision'],
    ['[/', '/]', 'box'], ['[\\', '\\]', 'box'], ['[/', '\\]', 'box'], ['[\\', '/]', 'box'], ['[', ']', 'box'], ['(', ')', 'round'], ['{', '}', 'decision'], ['>', ']', 'box'],
];

/** The flowchart a source holds, or undefined when it is not one this can draw. */
export function parseFlowchart(source: string, most = 26): { direction: 'TD' | 'LR'; nodes: Map<string, FlowNode>; edges: FlowEdge[] } | undefined {
    const lines = source.split(/\r?\n/).map(line => line.replace(/%%.*$/, '').trim()).filter(Boolean);
    const header = /^(?:graph|flowchart)(?:\s+(TD|TB|BT|LR|RL))?\s*;?$/i.exec(lines[0] ?? '');
    if (!header) { return undefined; }
    const direction = /^(LR|RL)$/i.test(header[1] ?? '') ? 'LR' : 'TD';
    const nodes = new Map<string, FlowNode>();
    const edges: FlowEdge[] = [];
    const node = (text: string, at: number): { id: string; end: number } | undefined => {
        const id = /^\s*([\p{L}\p{N}_][\p{L}\p{N}_.-]*)/u.exec(text.slice(at));
        if (!id) { return undefined; }
        let end = at + id[0].length;
        let label: string | undefined;
        let shape: FlowNode['shape'] = 'box';
        for (const [open, close, kind] of SHAPES) {
            if (!text.startsWith(open, end)) { continue; }
            const start = end + open.length;
            // A quoted label may hold the closing characters.
            const quoted = text[start] === '"' ? text.indexOf('"', start + 1) : -1;
            const finish = text.indexOf(close, quoted > 0 ? quoted : start);
            if (finish < 0) { continue; }
            label = text.slice(start, finish).trim();
            shape = kind;
            end = finish + close.length;
            break;
        }
        const known = nodes.get(id[1]);
        if (!known || label !== undefined) { nodes.set(id[1], { id: id[1], lines: labelLines(label ?? known?.lines.join(' ') ?? id[1], most), shape: label !== undefined ? shape : known?.shape ?? 'box' }); }
        return { id: id[1], end };
    };
    const group = (text: string, at: number): { ids: string[]; end: number } | undefined => {
        const ids: string[] = [];
        let end = at;
        for (;;) {
            const found = node(text, end);
            if (!found) { return ids.length ? { ids, end } : undefined; }
            ids.push(found.id);
            end = found.end;
            const and = /^\s*&\s*/.exec(text.slice(end));
            if (!and) { return { ids, end }; }
            end += and[0].length;
        }
    };
    const link = (text: string, at: number): { label?: string; end: number } | undefined => {
        const rest = text.slice(at);
        const worded = /^\s*(?:--|==|-\.)\s+([^|]+?)\s+(?:-{2,}>|={2,}>|\.-+>|-{3,}|={3,}|-\.-)\s*/.exec(rest);
        if (worded) { return { label: worded[1].trim(), end: at + worded[0].length }; }
        const plain = /^\s*<?(?:-{2,}|={2,}|-\.+-)[>ox]?\s*(?:\|([^|]*)\|)?\s*/.exec(rest);
        return plain && /[-=]/.test(plain[0]) ? { label: plain[1]?.trim() || undefined, end: at + plain[0].length } : undefined;
    };
    for (const line of lines.slice(1)) {
        for (const statement of line.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
            const text = statement.trim();
            if (!text || /^(classDef|class|style|linkStyle|click|subgraph|end|direction|accTitle|accDescr)\b/.test(text)) { continue; }
            let from = group(text, 0);
            if (!from) { return undefined; }
            let at = from.end;
            while (at < text.length) {
                const arrow = link(text, at);
                if (!arrow) { break; }
                const to = group(text, arrow.end);
                if (!to) { return undefined; }
                for (const a of from.ids) { for (const b of to.ids) { edges.push({ from: a, to: b, label: arrow.label }); } }
                from = to;
                at = to.end;
            }
        }
    }
    return nodes.size ? { direction, nodes, edges } : undefined;
}

/** Layers from the sources down; edges that close a cycle are set apart. Long edges pass through dummies. */
function layered(nodes: Map<string, FlowNode>, edges: FlowEdge[]): { layers: string[][]; forward: FlowEdge[]; back: FlowEdge[] } {
    const order = [...nodes.keys()];
    const out = new Map<string, FlowEdge[]>(order.map(id => [id, []]));
    for (const edge of edges) { out.get(edge.from)?.push(edge); }
    const back: FlowEdge[] = [];
    const state = new Map<string, 1 | 2>();
    const visit = (id: string): void => {
        state.set(id, 1);
        for (const edge of out.get(id) ?? []) {
            const seen = state.get(edge.to);
            if (seen === 1) { back.push(edge); } else if (!seen) { visit(edge.to); }
        }
        state.set(id, 2);
    };
    const incoming = new Set(edges.map(edge => edge.to));
    for (const id of [...order.filter(id => !incoming.has(id)), ...order]) { if (!state.has(id)) { visit(id); } }
    const forward = edges.filter(edge => !back.includes(edge) && edge.from !== edge.to);
    const level = new Map<string, number>(order.map(id => [id, 0]));
    for (let pass = 0; pass < order.length; pass++) {
        let moved = false;
        for (const edge of forward) {
            const next = level.get(edge.from)! + 1;
            if (next > level.get(edge.to)!) { level.set(edge.to, next); moved = true; }
        }
        if (!moved) { break; }
    }
    const layers: string[][] = [];
    for (const id of order) { (layers[level.get(id)!] ??= []).push(id); }
    // A long edge goes through a point in each layer it crosses.
    let dummies = 0;
    const through: FlowEdge[] = [];
    for (const edge of forward) {
        let from = edge.from;
        // Its words go with its first stretch, where the line is its own (its arrow may be shared).
        let label = edge.label;
        for (let layer = level.get(edge.from)! + 1; layer < level.get(edge.to)!; layer++) {
            const id = `\u0000${dummies++}`;
            layers[layer].push(id);
            through.push({ from, to: id, label });
            label = undefined;
            from = id;
        }
        through.push({ from, to: edge.to, label });
    }
    // Fewer crossings: each node goes toward the middle of its neighbours, down and up a few times.
    const place = (layer: string[]): Map<string, number> => new Map(layer.map((id, i) => [id, i]));
    for (let sweep = 0; sweep < 4; sweep++) {
        const down = sweep % 2 === 0;
        const range = down ? layers.map((_, i) => i).slice(1) : layers.map((_, i) => i).slice(0, -1).reverse();
        for (const i of range) {
            const near = place(layers[down ? i - 1 : i + 1]);
            const weight = (id: string): number => {
                const linked = through.filter(edge => down ? edge.to === id && near.has(edge.from) : edge.from === id && near.has(edge.to)).map(edge => near.get(down ? edge.from : edge.to)!);
                return linked.length ? linked.reduce((sum, n) => sum + n, 0) / linked.length : layers[i].indexOf(id);
            };
            const weights = new Map(layers[i].map(id => [id, weight(id)]));
            layers[i].sort((a, b) => weights.get(a)! - weights.get(b)!);
        }
    }
    return { layers, forward: through, back };
}

const isDummy = (id: string): boolean => id.startsWith('\u0000');

function drawTopDown(chart: NonNullable<ReturnType<typeof parseFlowchart>>, width: number, paint: Paint): string[] | undefined {
    const { nodes } = chart;
    const { layers, forward, back } = layered(nodes, chart.edges);
    const size = (id: string): { w: number; h: number } => {
        if (isDummy(id)) { return { w: 1, h: 1 }; }
        const node = nodes.get(id)!;
        const text = node.shape === 'decision' ? node.lines.map((line, i) => i ? line : `◇ ${line}`) : node.lines;
        return { w: Math.max(...text.map(line => displayWidth(line))) + 4, h: text.length + 2 };
    };
    const GAP = 3;
    const rowsOf = layers.map(layer => Math.max(...layer.map(id => size(id).h)));
    const widths = layers.map(layer => layer.reduce((sum, id) => sum + size(id).w, 0) + GAP * (layer.length - 1));
    const total = Math.max(...widths);
    if (total > width) { return undefined; }
    const position = new Map<string, { x: number; y: number; w: number; h: number }>();
    let y = 0;
    // Every layer is centred on one column, so that a chain of single boxes goes straight down.
    const axis = Math.floor(total / 2);
    layers.forEach((layer, i) => {
        let x = axis - Math.floor(widths[i] / 2);
        for (const id of layer) {
            const { w, h } = size(id);
            position.set(id, { x, y, w, h: isDummy(id) ? rowsOf[i] : h });
            x += w + GAP;
        }
        y += rowsOf[i] + 3;
    });
    const canvas = new Canvas();
    for (const [id, at] of position) {
        if (isDummy(id)) { canvas.vline(at.x, at.y - 1, at.y + at.h); continue; }
        const node = nodes.get(id)!;
        const text = node.shape === 'decision' ? node.lines.map((line, i) => i ? line : `◇ ${line}`) : node.lines;
        canvas.box(at.x, at.y, at.w, text, node.shape === 'round');
    }
    const centre = (at: { x: number; w: number }): number => at.x + Math.floor(at.w / 2);
    const labels: { x: number; y: number; text: string }[] = [];
    for (const edge of forward) {
        const a = position.get(edge.from)!;
        const b = position.get(edge.to)!;
        const x1 = centre(a), x2 = centre(b);
        // A line passing by turns where the boxes' lines do, so that they meet on one row.
        const bottom = a.y + a.h - 1;
        const bus = bottom + 2;
        const top = b.y;
        if (!isDummy(edge.from)) { canvas.join(x1, bottom, DOWN); }
        canvas.vline(x1, bottom, bus);
        canvas.hline(bus, x1, x2);
        if (isDummy(edge.to)) {
            canvas.vline(x2, bus, top);
            if (edge.label) { labels.push({ x: x2 + 2, y: bus + 1, text: edge.label }); }
            continue;
        }
        canvas.vline(x2, bus, top - 1);
        canvas.put(x2, top - 1, '▼', 'arrow');
        if (edge.label) { labels.push({ x: x2 + 2, y: top - 1, text: edge.label }); }
    }
    const left: string[] = [];
    for (const label of labels) {
        const text = label.text.length > 18 ? label.text.slice(0, 17) + '…' : label.text;
        if (canvas.free(label.x, label.y, displayWidth(text) + 1) && label.x + displayWidth(text) <= width) { canvas.text(label.x, label.y, text, 'label'); } else { left.push(label.text); }
    }
    const rows = canvas.rows(paint);
    const name = (id: string): string => nodes.get(id)?.lines.join(' ') ?? id;
    for (const edge of back) { rows.push(paint.gray(`  ↺ ${name(edge.from)} → ${name(edge.to)}${edge.label ? ` (${edge.label})` : ''}`)); }
    return canvas.width > width ? undefined : rows;
}

function drawLeftRight(chart: NonNullable<ReturnType<typeof parseFlowchart>>, width: number, paint: Paint): string[] | undefined {
    const { nodes } = chart;
    const { layers, forward, back } = layered(nodes, chart.edges);
    const size = (id: string): { w: number; h: number } => {
        if (isDummy(id)) { return { w: 1, h: 1 }; }
        const node = nodes.get(id)!;
        const text = node.shape === 'decision' ? node.lines.map((line, i) => i ? line : `◇ ${line}`) : node.lines;
        return { w: Math.max(...text.map(line => displayWidth(line))) + 4, h: text.length + 2 };
    };
    const columns = layers.map(layer => Math.max(...layer.map(id => size(id).w)));
    // Room between columns for the edges' words.
    const gaps = layers.map((_, i) => Math.min(22, 6 + Math.max(0, ...forward.filter(edge => layers[i + 1]?.includes(edge.to) && edge.label).map(edge => displayWidth(edge.label!) + 2))));
    const total = columns.reduce((sum, w, i) => sum + w + (i < columns.length - 1 ? gaps[i] : 0), 0);
    if (total > width) { return undefined; }
    const heights = layers.map(layer => layer.reduce((sum, id) => sum + size(id).h, 0) + (layer.length - 1));
    const tallest = Math.max(...heights);
    const position = new Map<string, { x: number; y: number; w: number; h: number }>();
    let x = 0;
    const axis = Math.floor(tallest / 2);
    layers.forEach((layer, i) => {
        let y = axis - Math.floor(heights[i] / 2);
        for (const id of layer) {
            const { w, h } = size(id);
            position.set(id, { x, y, w: isDummy(id) ? columns[i] : w, h });
            y += h + 1;
        }
        x += columns[i] + gaps[i];
    });
    const canvas = new Canvas();
    for (const [id, at] of position) {
        if (isDummy(id)) { canvas.hline(at.y, at.x - 1, at.x + at.w); continue; }
        const node = nodes.get(id)!;
        const text = node.shape === 'decision' ? node.lines.map((line, i) => i ? line : `◇ ${line}`) : node.lines;
        canvas.box(at.x, at.y, at.w, text, node.shape === 'round');
    }
    const middle = (at: { y: number; h: number }): number => at.y + Math.floor(at.h / 2);
    for (const edge of forward) {
        const a = position.get(edge.from)!;
        const b = position.get(edge.to)!;
        const y1 = middle(a), y2 = middle(b);
        const right = a.x + a.w - 1;
        const bus = right + 2;
        if (!isDummy(edge.from)) { canvas.join(right, y1, RIGHT); }
        canvas.hline(y1, right, bus);
        canvas.vline(bus, y1, y2);
        if (isDummy(edge.to)) {
            canvas.hline(y2, bus, b.x - 1);
            if (edge.label) {
                const text = edge.label.length > 18 ? edge.label.slice(0, 17) + '…' : edge.label;
                if (displayWidth(text) <= b.x - bus - 3) { canvas.text(bus + 1, y2, ` ${text} `, 'label'); }
            }
            continue;
        }
        canvas.hline(y2, bus, b.x - 2);
        canvas.put(b.x - 1, y2, '▶', 'arrow');
        if (edge.label) {
            const text = edge.label.length > 18 ? edge.label.slice(0, 17) + '…' : edge.label;
            if (displayWidth(text) <= b.x - bus - 3) { canvas.text(bus + 1, y2, ` ${text} `, 'label'); }
        }
    }
    const rows = canvas.rows(paint);
    const name = (id: string): string => nodes.get(id)?.lines.join(' ') ?? id;
    for (const edge of back) { rows.push(paint.gray(`  ↺ ${name(edge.from)} → ${name(edge.to)}${edge.label ? ` (${edge.label})` : ''}`)); }
    return canvas.width > width ? undefined : rows;
}

// ─── Sequence diagrams ──────────────────────────────────────────────────────

type SequenceEvent =
    | { kind: 'message'; from: number; to: number; text: string; dashed: boolean }
    | { kind: 'note'; at: number[]; side: 'left' | 'right' | 'over'; text: string }
    | { kind: 'block'; text: string };

export function parseSequence(source: string): { people: string[]; events: SequenceEvent[] } | undefined {
    const lines = source.split(/\r?\n/).map(line => line.replace(/%%.*$/, '').trim()).filter(Boolean);
    if (!/^sequenceDiagram\b/.test(lines[0] ?? '')) { return undefined; }
    const ids: string[] = [];
    const names: string[] = [];
    const person = (id: string, name = id): number => {
        const known = ids.indexOf(id);
        if (known >= 0) { if (name !== id) { names[known] = name; } return known; }
        ids.push(id);
        names.push(name);
        return ids.length - 1;
    };
    const events: SequenceEvent[] = [];
    let numbered = false;
    let count = 0;
    for (const line of lines.slice(1)) {
        const declared = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/.exec(line);
        if (declared) { person(declared[1].trim(), declared[2]?.trim()); continue; }
        if (line === 'autonumber') { numbered = true; continue; }
        if (/^(activate|deactivate|title|box|end\s*box)\b/.test(line)) { continue; }
        const message = /^([^-<>\s][^-<>]*?)\s*(--?>>|--?>|--?x|--?\))\s*[+-]?\s*([^:]+?)\s*:\s*(.*)$/.exec(line);
        if (message) {
            const text = message[4].trim();
            events.push({ kind: 'message', from: person(message[1].trim()), to: person(message[3].trim()), text: numbered ? `${++count}. ${text}` : text, dashed: message[2].startsWith('--') });
            continue;
        }
        const note = /^note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/i.exec(line);
        if (note) {
            events.push({ kind: 'note', at: note[2].split(',').map(name => person(name.trim())), side: note[1].toLowerCase().startsWith('left') ? 'left' : note[1].toLowerCase().startsWith('right') ? 'right' : 'over', text: note[3].trim() });
            continue;
        }
        const block = /^(loop|alt|else|opt|par|and|critical|break|rect|end)\b\s*(.*)$/.exec(line);
        if (block) { if (block[1] !== 'rect') { events.push({ kind: 'block', text: `${block[1]}${block[2] ? ` ${block[2]}` : ''}` }); } continue; }
        return undefined;
    }
    return ids.length ? { people: names.map(name => name.replace(/<br\s*\/?>/gi, ' ')), events } : undefined;
}

function drawSequence(chart: NonNullable<ReturnType<typeof parseSequence>>, width: number, paint: Paint): string[] | undefined {
    const { people, events } = chart;
    const boxes = people.map(name => displayWidth(name) + 4);
    // Room between lifelines: the boxes, and the words of what passes between them.
    const gaps = people.slice(1).map((_, i) => Math.ceil(boxes[i] / 2 + boxes[i + 1] / 2) + 2);
    for (const event of events) {
        if (event.kind !== 'message' || event.from === event.to) { continue; }
        const [a, b] = event.from < event.to ? [event.from, event.to] : [event.to, event.from];
        const need = displayWidth(event.text) + 6;
        const have = gaps.slice(a, b).reduce((sum, gap) => sum + gap, 0);
        if (need > have) { gaps[b - 1] += need - have; }
    }
    const centres: number[] = [Math.floor(boxes[0] / 2)];
    for (const gap of gaps) { centres.push(centres[centres.length - 1] + gap); }
    const selfRoom = Math.max(0, ...events.map(event => event.kind === 'message' && event.from === event.to ? displayWidth(event.text) + 6 : event.kind === 'note' && event.side === 'right' ? displayWidth(event.text) + 6 : 0));
    const total = centres[centres.length - 1] + Math.max(Math.ceil(boxes[boxes.length - 1] / 2), selfRoom);
    if (total > width) { return undefined; }
    const canvas = new Canvas();
    people.forEach((name, i) => canvas.box(centres[i] - Math.floor(boxes[i] / 2), 0, boxes[i], [name], false));
    let y = 3;
    const lifeTo: number[] = [];
    for (const event of events) {
        if (event.kind === 'block') {
            canvas.text(centres[0] + 2, y, `[${event.text.replace(/^(\w+)/, '$1]')}`.replace(/\]\]$/, ']'), 'label');
            lifeTo.push(y);
            y += 1;
            continue;
        }
        if (event.kind === 'note') {
            const text = event.text;
            const w = displayWidth(text) + 4;
            const first = Math.min(...event.at), last = Math.max(...event.at);
            const x = event.side === 'right' ? centres[first] + 2 : event.side === 'left' ? Math.max(0, centres[first] - 2 - w)
                : Math.max(0, Math.floor((centres[first] + centres[last]) / 2 - w / 2));
            canvas.box(x, y, w, [text], false, 'note');
            y += 3;
            continue;
        }
        const style: Style = 'line';
        if (event.from === event.to) {
            const x = centres[event.from];
            canvas.text(x + 2, y, event.text, 'text');
            canvas.hline(y + 1, x, x + 3, style);
            canvas.join(x, y + 1, UP | DOWN);
            canvas.vline(x + 3, y + 1, y + 2, style);
            canvas.hline(y + 2, x + 1, x + 3, style);
            canvas.put(x + 1, y + 2, '◀', 'arrow');
            y += 3;
            continue;
        }
        const x1 = centres[event.from], x2 = centres[event.to];
        const [a, b] = x1 < x2 ? [x1, x2] : [x2, x1];
        canvas.text(a + Math.max(2, Math.floor((b - a - displayWidth(event.text)) / 2)), y, event.text, 'text');
        for (let x = a + 1; x < b; x++) { canvas.put(x, y + 1, event.dashed ? '╌' : '─', 'line'); }
        canvas.put(x2 > x1 ? b - 1 : a + 1, y + 1, x2 > x1 ? '▶' : '◀', 'arrow');
        y += 2;
    }
    // Lifelines, under everything drawn so far.
    for (const x of centres) { for (let row = 3; row < y; row++) { if (canvas.free(x, row, 1)) { canvas.join(x, row, UP | DOWN); } } }
    const rows = canvas.rows(paint);
    return canvas.width > width ? undefined : rows;
}

/**
 * A mermaid diagram as rows of the terminal, `width` columns at most; undefined when it is of a kind this
 * does not draw, cannot be read, or is too large (the code is shown instead).
 */
export function renderDiagram(source: string, width: number, paint: Paint): string[] | undefined {
    try {
        const sequence = parseSequence(source);
        if (sequence) { return sequence.events.length > 120 ? undefined : drawSequence(sequence, width, paint); }
        // Too wide: its boxes are made narrower, then it is drawn the other way.
        for (const most of [26, 16, 10]) {
            const chart = parseFlowchart(source, most);
            if (!chart || chart.nodes.size > 40 || chart.edges.length > 80) { return undefined; }
            const drawn = chart.direction === 'LR' ? drawLeftRight(chart, width, paint) ?? drawTopDown(chart, width, paint)
                : drawTopDown(chart, width, paint) ?? drawLeftRight(chart, width, paint);
            if (drawn) { return drawn; }
        }
        return undefined;
    } catch {
        return undefined;
    }
}
