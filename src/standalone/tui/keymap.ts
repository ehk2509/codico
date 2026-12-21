/**
 * What the keys of the chat do, and the person's own choice of them (~/.codico/keys.json, set with /keys).
 * Keys that are part of typing (Enter, Esc, Tab, Ctrl+C, arrows) are not up for choice.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Key } from './keys';

export type Action = 'palette' | 'find' | 'output' | 'panel' | 'agents' | 'history' | 'image' | 'model' | 'mode' | 'tasks' | 'newline' | 'clear' | 'shell' | 'quit';

export interface ActionInfo { id: Action; what: string; /** For the panel under the box, where room is short. */ short: string; keys: string[] }

/** The first key of each is the one shown. */
export const ACTIONS: ActionInfo[] = [
    { id: 'palette', what: 'commands and settings', short: 'find a command', keys: ['ctrl+p', 'f1', 'alt+p'] },
    { id: 'find', what: 'search the conversation', short: 'search this chat', keys: ['ctrl+f', 'alt+/'] },
    { id: 'output', what: 'tool output in full', short: 'tool output in full', keys: ['ctrl+o'] },
    { id: 'panel', what: 'tasks, changes and context', short: 'tasks, changes', keys: ['ctrl+b', 'alt+s'] },
    { id: 'agents', what: 'the agents at work', short: 'agents', keys: ['ctrl+g', 'alt+g'] },
    { id: 'history', what: 'search what you typed', short: 'search past input', keys: ['ctrl+r'] },
    { id: 'image', what: 'paste an image', short: 'paste an image', keys: ['ctrl+v', 'alt+v'] },
    { id: 'model', what: 'next favourite model', short: 'next favourite', keys: ['alt+m'] },
    { id: 'mode', what: 'switch mode', short: 'switch mode', keys: ['shift+tab'] },
    { id: 'tasks', what: 'the whole task list', short: 'all tasks', keys: ['ctrl+t'] },
    { id: 'newline', what: 'new line (also \\ enter)', short: 'new line', keys: ['ctrl+j', 'alt+enter'] },
    { id: 'clear', what: 'clear the screen', short: 'clear the screen', keys: ['ctrl+l'] },
    { id: 'shell', what: 'to the shell (fg returns)', short: 'to the shell', keys: ['ctrl+z'] },
    { id: 'quit', what: 'quit', short: 'quit', keys: ['ctrl+d'] },
];

/** Names of keys as they are written: "ctrl+p", "alt+enter", "shift+tab", "f1". */
export function keyName(key: Key): string | undefined {
    let name = key.name === 'undefined' ? undefined : key.name;
    // Alt with a sign (alt+/) has no name of its own.
    if (!name && key.meta && key.sequence?.length === 2) { name = key.sequence[1]; }
    // A Line Feed is what Ctrl+J sends.
    if (name === 'enter') { return key.meta ? 'alt+enter' : 'ctrl+j'; }
    if (name === 'return') { name = 'enter'; }
    if (!name) { return undefined; }
    return `${key.ctrl ? 'ctrl+' : ''}${key.meta && name !== 'escape' ? 'alt+' : ''}${key.shift && (name.length > 1) ? 'shift+' : ''}${name}`;
}

/** Needed for typing, or taken by the box itself. */
const RESERVED = new Set(['enter', 'escape', 'tab', 'ctrl+c', 'ctrl+m', 'ctrl+i', 'ctrl+h', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'space', 'pageup', 'pagedown', 'ctrl+a', 'ctrl+e', 'ctrl+u', 'ctrl+w', 'ctrl+k', 'alt+backspace', 'alt+b', 'alt+f', 'alt+d']);

/** Why a key cannot be given to an action, or undefined when it can. */
export function keyProblem(name: string | undefined): string | undefined {
    if (!name) { return 'the terminal sends nothing Codico knows for that key'; }
    if (RESERVED.has(name)) { return `${name} is needed for typing`; }
    if (!/^(?:(?:ctrl|alt|shift)\+)+[a-z0-9\][\\/.,;'`=-]$|^(?:(?:ctrl|alt|shift)\+)*(?:f\d{1,2}|tab|enter|insert)$/.test(name) || /^shift\+[^+]$/.test(name)) { return 'use ctrl or alt with a letter, or a function key'; }
    return undefined;
}

/** Keys VS Code acts on itself also while its terminal has the focus (not on macOS, where it uses cmd). */
const VSCODE_KEEPS = new Set(['ctrl+p', 'ctrl+f', 'ctrl+j', 'ctrl+b', 'f1']);

export class Keymap {
    private own: Partial<Record<Action, string[]>> = {};
    private readonly taken: ReadonlySet<string>;

    constructor(private readonly file: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) {
        this.taken = env.TERM_PROGRAM === 'vscode' && platform !== 'darwin' ? VSCODE_KEEPS : new Set();
        try {
            const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
            for (const { id } of ACTIONS) {
                const value = saved[id];
                const keys = (Array.isArray(value) ? value : [value]).filter((key): key is string => typeof key === 'string' && !keyProblem(key.toLowerCase())).map(key => key.toLowerCase());
                if (keys.length || (Array.isArray(value) && !value.length)) { this.own[id] = keys; }
            }
        } catch { /* none, or not readable: the usual keys */ }
    }

    keys(action: Action): string[] { return this.own[action] ?? ACTIONS.find(info => info.id === action)!.keys; }

    /** The key to name in a hint: the first that reaches Codico in this terminal. */
    shown(action: Action): string { const keys = this.keys(action); return keys.find(key => !this.taken.has(key)) ?? keys[0] ?? ''; }

    /** What this key does here. One the person chose comes before a usual one. */
    action(key: Key): Action | undefined {
        const name = keyName(key);
        if (!name) { return undefined; }
        const chosen = ACTIONS.find(({ id }) => this.own[id]?.includes(name));
        return (chosen ?? ACTIONS.find(({ id }) => !this.own[id] && this.keys(id).includes(name)))?.id;
    }

    /** Give an action a key of its own (undefined: the usual ones again). The key leaves the action that had it. */
    set(action: Action, name: string | undefined): void {
        if (name === undefined) { delete this.own[action]; }
        else {
            for (const { id } of ACTIONS) { if (id !== action && this.keys(id).includes(name)) { this.own[id] = this.keys(id).filter(key => key !== name); } }
            this.own[action] = [name];
        }
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(this.own, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(temp, this.file);
    }

    changed(action: Action): boolean { return !!this.own[action]; }
}
