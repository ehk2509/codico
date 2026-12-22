/**
 * The side panel: what this conversation is about at a glance (the model and its context, the tasks, the
 * changed files, the steps), in sections that share the height. Lines that lead somewhere can be chosen
 * with the keyboard or clicked. Where there is no room for a panel, the same sections are a full-screen view.
 */
import { Paint, SYMBOLS, displayWidth, sanitize, shortPath, truncate } from './ansi';
import type { Key } from './keys';
import type { PagerContent, PagerRow } from './pager';

export interface SideItem {
    /** Styled text; it is cut to the panel's width. */
    text: string;
    /** The text is a path (without colours): its end is kept. */
    path?: boolean;
    /** At the right edge (a count, a time). */
    aside?: string;
    /** The aside goes when the text has no room beside it. */
    spare?: boolean;
    /** What Enter or a click does. */
    open?: () => void;
}

export interface SideSection {
    title: string;
    aside?: string;
    items: SideItem[];
    /** The item that stays in view when not all fit (the task at work). */
    around?: number;
}

/** Fewest rows a list is cut to before a whole section is left out. */
const FEWEST = 3;

/** Text with something at the right edge. */
function spread(text: string, aside: string | undefined, width: number): string {
    if (!aside) { return truncate(text, width); }
    const left = truncate(text, Math.max(4, width - displayWidth(aside) - 1));
    return left + ' '.repeat(Math.max(1, width - displayWidth(left) - displayWidth(aside))) + aside;
}
/** A line of a section: what marks it as chosen, its text and its aside. */
function line(item: SideItem, mark: string, chosen: boolean, width: number, paint: Paint): string {
    const aside = item.spare && item.aside && displayWidth(mark + item.text + item.aside) >= width ? undefined : item.aside;
    const room = width - displayWidth(mark) - (aside ? displayWidth(aside) + 1 : 0);
    const text = item.path ? shortPath(item.text, Math.max(4, room)) : truncate(item.text, Math.max(4, room));
    return spread(mark + (chosen ? paint.bold(text) : text), aside, width);
}
/** The items that lead somewhere, in order. */
const openable = (sections: SideSection[]): SideItem[] => sections.flatMap(section => section.items.filter(item => item.open));

export class Sidebar {
    /** The chosen one of the items that lead somewhere, while the panel has the keyboard. */
    private at: number | undefined;
    /** For each row on the screen, the item it stands for. */
    private hits: (SideItem | undefined)[] = [];

    constructor(private readonly paint: Paint, private readonly sections: () => SideSection[]) { }

    get focused(): boolean { return this.at !== undefined; }
    blur(): void { this.at = undefined; }

    /** Give the panel the keyboard; false when nothing in it leads anywhere. */
    focus(): boolean {
        if (!openable(this.sections()).length) { return false; }
        this.at = 0;
        return true;
    }

    /** A key while the panel has the keyboard; false: it is not for the panel. */
    key(_text: string | undefined, key: Key): boolean {
        if (this.at === undefined) { return false; }
        const items = openable(this.sections());
        if (!items.length || key.name === 'escape') { this.blur(); return key.name === 'escape'; }
        this.at = Math.min(this.at, items.length - 1);
        if (key.name === 'up' || (key.name === 'tab' && key.shift)) { this.at = (this.at - 1 + items.length) % items.length; return true; }
        if (key.name === 'down' || key.name === 'tab') { this.at = (this.at + 1) % items.length; return true; }
        if (key.name === 'return' || key.name === 'enter') { items[this.at].open!(); return true; }
        // Typing goes on in the box.
        this.blur();
        return false;
    }

    /** A click on a row (from 0) of the panel. */
    click(row: number): boolean {
        const item = this.hits[row];
        if (!item?.open) { return false; }
        item.open();
        return true;
    }

    rows(height: number, width: number): string[] {
        const p = this.paint;
        let sections = this.sections().filter(section => section.items.length);
        const items = openable(sections);
        const chosen = this.at === undefined ? undefined : items[Math.min(this.at, items.length - 1)];
        // Lists give up rows, the longest first; when that is not enough, the last sections go.
        const limits = sections.map(section => section.items.length);
        const needed = (): number => limits.reduce((sum, limit) => sum + limit + 2, 0) - 1;
        while (sections.length && needed() > height) {
            const longest = limits.indexOf(Math.max(...limits));
            if (limits[longest] > FEWEST) { limits[longest]--; } else { limits.pop(); sections = sections.slice(0, limits.length); }
        }
        const rows: string[] = [];
        this.hits = [];
        const add = (text: string, item?: SideItem): void => { this.hits[rows.length] = item; rows.push(text); };
        sections.forEach((section, i) => {
            if (rows.length) { add(''); }
            add(spread(p.bold(section.title), section.aside && p.gray(section.aside), width));
            const { items } = section;
            const cut = limits[i] < items.length;
            const count = cut ? limits[i] - 1 : items.length;
            const focus = chosen && items.includes(chosen) ? items.indexOf(chosen) : section.around ?? 0;
            const top = Math.max(0, Math.min(focus - Math.floor(count / 2), items.length - count));
            for (const item of items.slice(top, top + count)) {
                add(line(item, item === chosen ? p.accent(SYMBOLS.prompt + ' ') : '  ', item === chosen, width, p), item);
            }
            if (cut) { add(p.gray(`  … ${items.length - count} more`)); }
        });
        return rows;
    }
}

/** The same sections in full screen, all of them whole. `choose` is told what was opened, once the view has closed. */
export function overview(paint: Paint, sections: () => SideSection[], choose: (open: () => void) => void): PagerContent {
    return {
        title: () => `${paint.accent(SYMBOLS.dot)} ${paint.bold('Overview')}`,
        rows(width, selected): PagerRow[] {
            const now = sections();
            const all = openable(now);
            const wide = Math.min(width, 100);
            return now.filter(section => section.items.length).flatMap((section, i): PagerRow[] => [
                ...(i ? [{ text: '' }] : []),
                { text: spread(paint.bold(section.title), section.aside && paint.gray(section.aside), wide), section: true },
                ...section.items.map((item): PagerRow => {
                    const at = item.open ? all.indexOf(item) : -1;
                    const here = at >= 0 && at === selected;
                    return { text: line(item, here ? paint.accent(SYMBOLS.here + ' ') : '  ', here, wide, paint), item: at >= 0 ? at : undefined };
                }),
            ]);
        },
        hints: () => openable(sections()).length ? ['tab goes to a line', 'enter opens it'] : ['↑↓ pgup pgdn'],
        key(_text, key, selected) {
            if (key.name !== 'return' && key.name !== 'enter') { return undefined; }
            const item = selected === undefined ? undefined : openable(sections())[selected];
            if (!item) { return { notice: 'tab goes to a line, enter opens it' }; }
            choose(item.open!);
            return 'close';
        },
    };
}

/** What the sections are made of. */
export interface PanelFacts {
    model: string;
    effort: string;
    /** The mode's name, and whether it works without asking. */
    mode: string;
    auto: boolean;
    folder: string;
    branch: string;
    /** Tokens of the last request, and how many the model can take. */
    context?: { used: number; window?: number };
    tokens: { in: number; out: number };
    costUsd: number;
    /** The session's budget in dollars, with what the person allowed beyond it. */
    costBudget?: number;
    requests: number;
    tasks: { status: string; text: string }[];
    changes: { path: string; added: number; removed: number }[];
    openChange: (path: string) => void;
    queued: string[];
    /** Other agents: how each is doing. */
    agents: PanelAgent[];
    /** The steps so far, for the advanced layout. */
    steps?: { title: string; state: 'running' | 'done' | 'failed'; seconds: number; open: () => void }[];
    /** How long Codico has worked in this conversation, and whether it does now. */
    workedSeconds: number;
    working: boolean;
}

/** An agent as the panel and the rows above the box show it. */
export interface PanelAgent { name: string; role: string; state: 'working' | 'waiting' | 'done' | 'failed' | 'stopped'; doing: string; seconds: number; tokens: number; costUsd: number; files: number; added: number; removed: number; merged: boolean; open: () => void }

/** One agent in one line: how it is, its name, and what it does or did. */
export function agentLine(p: Paint, agent: PanelAgent): { mark: string; text: string; aside: string } {
    const mark = { working: p.accent('●'), waiting: p.yellow('?'), done: p.green(SYMBOLS.check), failed: p.red(SYMBOLS.cross), stopped: p.yellow('■') }[agent.state];
    const changed = agent.files ? `${agent.files} file${agent.files === 1 ? '' : 's'} ${p.green('+' + agent.added)} ${p.red('−' + agent.removed)}` : '';
    const text = agent.state === 'working' ? p.gray(agent.doing) : agent.state === 'waiting' ? p.yellow(agent.doing) : [agent.merged ? p.gray('its work is in') : changed, agent.state === 'failed' ? p.red(agent.doing) : ''].filter(Boolean).join(p.gray(' · ')) || p.gray(agent.state);
    return { mark, text, aside: p.gray(duration(agent.seconds)) };
}

const short = (n: number): string => n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + 'M' : n >= 10_000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
export const duration = (seconds: number): string => seconds < 10 ? seconds.toFixed(1) + 's' : seconds < 60 ? Math.round(seconds) + 's'
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${String(Math.round(seconds % 60)).padStart(2, '0')}s` : `${Math.floor(seconds / 3600)}h ${String(Math.round(seconds % 3600 / 60)).padStart(2, '0')}m`;

/** The sections of the panel, from what is known now. */
export function panelSections(p: Paint, f: PanelFacts): SideSection[] {
    const one = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();
    const session: SideItem[] = [
        { text: f.model, aside: f.effort === 'medium' ? undefined : p.gray(f.effort) },
        { text: f.auto ? p.yellow(f.mode) : p.gray(f.mode), aside: f.branch ? p.gray(truncate(f.branch, 22)) : undefined },
        { text: f.folder, path: true },
    ];
    if (f.context) {
        const { used, window } = f.context;
        const share = window ? Math.min(1, used / window) : 0;
        const colour = share >= 0.8 ? p.red : share >= 0.6 ? p.yellow : p.green;
        const cells = Math.round(share * 10);
        session.push(window ? { text: `${p.gray('context')} ${colour('█'.repeat(cells))}${p.gray('░'.repeat(10 - cells))} ${Math.round(share * 100)}%`, aside: p.gray(`${short(used)} of ${short(window)}`), spare: true }
            : { text: p.gray(`context ${short(used)}`) });
    }
    if (f.requests) {
        if (f.tokens.in || f.tokens.out) { session.push({ text: p.gray(`${short(f.tokens.in)} in · ${short(f.tokens.out)} out`), aside: f.costUsd || f.costBudget ? (f.costBudget && f.costUsd >= f.costBudget * 0.8 ? p.yellow : p.gray)(`$${f.costUsd < 0.01 ? f.costUsd.toFixed(4) : f.costUsd.toFixed(2)}${f.costBudget ? ` of $${f.costBudget.toFixed(2)}` : ''}`) : undefined }); }
        session.push({ text: p.gray(`${f.requests} request${f.requests === 1 ? '' : 's'}`), aside: p.gray(`worked ${duration(f.workedSeconds)}`) });
    }
    // Once Codico has stopped, nothing is being worked on.
    const marks: Record<string, string> = { done: p.green(SYMBOLS.check), active: f.working ? p.accent('→') : p.yellow('○'), failed: p.red(SYMBOLS.cross) };
    const active = f.tasks.findIndex(task => task.status === 'active');
    const added = f.changes.reduce((sum, change) => sum + change.added, 0);
    const removed = f.changes.reduce((sum, change) => sum + change.removed, 0);
    const steps = f.steps ?? [];
    return [
        { title: 'Session', items: session },
        { title: 'Agents', aside: f.agents.some(agent => agent.state === 'working' || agent.state === 'waiting') ? `${f.agents.filter(agent => agent.state === 'working' || agent.state === 'waiting').length} working` : String(f.agents.length),
            items: f.agents.flatMap((agent): SideItem[] => {
                const { mark, text, aside } = agentLine(p, agent);
                return [{ text: `${mark} ${agent.name}${agent.role === agent.name ? '' : p.gray(` ${agent.role}`)}`, aside, open: agent.open }, { text: `  ${text}`, aside: agent.tokens ? p.gray(short(agent.tokens)) : undefined, spare: true }];
            }) },
        { title: 'Tasks', aside: `${f.tasks.filter(task => task.status === 'done').length} of ${f.tasks.length}`, around: active < 0 ? undefined : active,
            items: f.tasks.map(task => ({ text: `${marks[task.status] ?? p.gray('○')} ${task.status === 'active' && f.working ? p.bold(one(task.text)) : task.status === 'pending' || task.status === 'active' ? one(task.text) : p.gray(one(task.text))}` })) },
        { title: 'Changes', aside: `+${added} −${removed}`,
            items: f.changes.map(change => ({ text: one(change.path), path: true, aside: `${change.added ? p.green('+' + change.added) : ''}${change.added && change.removed ? ' ' : ''}${change.removed ? p.red('−' + change.removed) : ''}`, open: () => f.openChange(change.path) })) },
        { title: 'Waiting', aside: String(f.queued.length), items: f.queued.map(text => ({ text: one(text) })) },
        { title: 'Steps', aside: String(steps.length), around: steps.length - 1,
            items: steps.map(step => ({ text: `${step.state === 'running' ? p.accent('…') : step.state === 'failed' ? p.red(SYMBOLS.cross) : p.green(SYMBOLS.check)} ${one(step.title)}`, aside: p.gray(duration(step.seconds)), open: step.open })) },
    ];
}
