/**
 * Desktop control for the CLI (--allow-desktop): the agent reads the windows of other applications and
 * acts on their controls through the system's accessibility interface (desktopBridges.ts), by what they
 * are and what they are called, not by pixels: it works with models that read only text, and under
 * Wayland. It can also start the program it tests. Every action is asked first: what a window shows
 * goes to the model.
 */
import { ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import type { DesktopTool } from '../toolParser';
import { killWindowsTree } from '../terminalProcess';
import { LINUX_BRIDGE, MAC_BRIDGE, WINDOWS_BRIDGE } from './desktopBridges';
import type { CliApproval } from './nodeWorkspace';

export interface DesktopWindow { id: string; app: string; title: string; pid: number; role?: string }
export interface DesktopElement { path: string; role: string; name: string; value?: string; states: string[]; actions: string[] }
type Answer<T> = T | { error: string; detail: string };

/** Runs the bridge of this system with one request; gives its JSON answer. Tests give their own. */
export type BridgeRunner = (request: object, signal?: AbortSignal) => Promise<unknown>;

export function bridgeRunner(platform: NodeJS.Platform = process.platform): BridgeRunner {
    const run = (file: string, args: string[], signal?: AbortSignal): Promise<unknown> => new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal }, (error, stdout) => {
            const text = String(stdout).trim();
            if (text) { try { resolve(JSON.parse(text)); return; } catch { /* not JSON: the error says more */ } }
            reject(new Error(error ? `${error.message.split('\n')[0]}` : 'the accessibility helper gave no answer'));
        });
    });
    return (request, signal) => {
        const encoded = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
        if (platform === 'darwin') { return run('osascript', ['-l', 'JavaScript', '-e', MAC_BRIDGE, encoded], signal); }
        // PowerShell takes the script encoded: its quotes would not survive a command line.
        if (platform === 'win32') { return run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`& { ${WINDOWS_BRIDGE} } '${encoded}'`, 'utf16le').toString('base64')], signal); }
        return run('python3', ['-c', LINUX_BRIDGE, encoded], signal);
    };
}

/** What a failure means, for the model and the person. */
function explain(answer: { error: string; detail: string }, platform: NodeJS.Platform): string {
    if (answer.error === 'permission') { return 'macOS does not let this terminal control other applications. In System Settings → Privacy & Security → Accessibility, allow the terminal app, then try again.'; }
    if (answer.error === 'unavailable') { return platform === 'linux' ? `Desktop control needs the accessibility library: ${answer.detail}. On Debian and Ubuntu: sudo apt install python3-gi gir1.2-atspi-2.0` : answer.detail; }
    return answer.detail;
}

const isError = (value: unknown): value is { error: string; detail: string } => !!value && typeof value === 'object' && 'error' in value;

/** The window a name stands for: an id from `windows`, else a title or an application's name, whole or in part. */
export function matchWindow(windows: DesktopWindow[], wanted: string): DesktopWindow | string {
    const exact = windows.find(window => window.id === wanted);
    if (exact) { return exact; }
    const lower = wanted.toLowerCase().trim();
    const named = (test: (window: DesktopWindow) => boolean): DesktopWindow[] => windows.filter(test);
    for (const found of [named(w => w.title.toLowerCase() === lower), named(w => w.title.toLowerCase().includes(lower)), named(w => w.app.toLowerCase() === lower), named(w => w.app.toLowerCase().includes(lower))]) {
        if (found.length === 1) { return found[0]; }
        if (found.length > 1) { return `"${wanted}" matches ${found.length} windows: ${found.slice(0, 8).map(w => `${w.id} "${w.title}" (${w.app})`).join(', ')}. Give its id.`; }
    }
    return `No open window is called "${wanted}". Open ones: ${windows.slice(0, 15).map(w => `"${w.title || '(no title)'}" (${w.app})`).join(', ') || 'none'}.`;
}

/** Actions that do something to an element, not to its text (GTK gives labels clipboard and menu actions). */
const doing = (element: DesktopElement): string[] => element.actions.filter(action => !/^(?:clipboard|selection|link|menu)\./.test(action));

/** The element a name stands for: a path from `read`, else a name; when several have it, the one that can be used. */
export function matchElement(elements: DesktopElement[], wanted: string): DesktopElement | string {
    const byPath = elements.find(element => element.path === wanted.trim());
    if (byPath) { return byPath; }
    const lower = wanted.toLowerCase().trim();
    const named = elements.filter(element => element.name.toLowerCase() === lower || (element.value ?? '').toLowerCase() === lower);
    const usable = named.filter(element => doing(element).length);
    const shown = usable.filter(element => !element.states.includes('hidden'));
    const choice = shown.length ? shown : usable.length ? usable : named;
    if (choice.length === 1) { return choice[0]; }
    if (choice.length > 1) { return `${choice.length} elements are called "${wanted}": ${choice.slice(0, 8).map(element => `[${element.path}] ${element.role}`).join(', ')}. Give its path.`; }
    const partial = elements.filter(element => element.name.toLowerCase().includes(lower) && doing(element).length);
    if (partial.length === 1) { return partial[0]; }
    return `Nothing in the window is called "${wanted}"${partial.length ? `; these have it in their name: ${partial.slice(0, 8).map(element => `[${element.path}] ${element.role} "${element.name}"`).join(', ')}` : ''}. Read the window to see its elements.`;
}

/** An element as one line: [0/1] button "Greet" (focused) · actions: click. */
export function elementLine(element: DesktopElement): string {
    const depth = element.path.split('/').length - 1;
    const value = element.value !== undefined ? ` = "${element.value.replace(/\s+/g, ' ').slice(0, 120)}"` : '';
    const states = element.states.length ? ` (${element.states.join(', ')})` : '';
    const actions = doing(element).length ? ` · ${[...new Set(doing(element))].join(', ')}` : '';
    return `${'  '.repeat(Math.min(depth, 12))}[${element.path}] ${element.role}${element.name ? ` "${element.name.replace(/\s+/g, ' ').slice(0, 120)}"` : ''}${value}${states}${actions}`;
}

/** Roles that only hold others: left out of what the model reads when they have no name, value or action. */
const HOLDERS = new Set(['panel', 'filler', 'grouping', 'section', 'pane', 'group', 'custom', 'unknown', 'layered pane', 'scroll pane', 'viewport', 'redundant object']);

export class CliDesktop {
    private readonly started = new Set<ChildProcess>();

    constructor(private readonly approve: CliApproval, private readonly platform: NodeJS.Platform = process.platform,
        private readonly bridge: BridgeRunner = bridgeRunner(platform), private readonly env: NodeJS.ProcessEnv = process.env) { }

    private async ask<T>(request: object, signal: AbortSignal): Promise<Answer<T>> {
        try { return await this.bridge(request, signal) as Answer<T>; }
        catch (error) { return { error: 'failed', detail: (error as Error).message }; }
    }

    private async windows(signal: AbortSignal): Promise<DesktopWindow[] | string> {
        const listed = await this.ask<DesktopWindow[]>({ op: 'windows' }, signal);
        if (isError(listed)) { return explain(listed, this.platform); }
        return Array.isArray(listed) ? listed : [];
    }

    private async window(wanted: string | undefined, signal: AbortSignal): Promise<DesktopWindow | string> {
        if (!wanted) { return 'Name the window: its title, its application, or its id from desktop windows.'; }
        const windows = await this.windows(signal);
        return typeof windows === 'string' ? windows : matchWindow(windows, wanted);
    }

    private async read(window: DesktopWindow, limit: number, signal: AbortSignal): Promise<{ elements: DesktopElement[]; more: number } | string> {
        const read = await this.ask<{ elements: DesktopElement[]; more: number }>({ op: 'read', window: window.id, limit }, signal);
        return isError(read) ? explain(read, this.platform) : { elements: read.elements ?? [], more: read.more ?? 0 };
    }

    async run(tool: DesktopTool, signal: AbortSignal): Promise<string> {
        if (tool.action === 'open') { return this.open(tool.command ?? '', signal); }
        if (tool.action === 'windows') {
            if (!await this.approve('command', 'Desktop: list the open windows (their titles go to the model)')) { return 'Denied: the user did not approve listing the windows'; }
            const windows = await this.windows(signal);
            if (typeof windows === 'string') { return `[desktop] ${windows}`; }
            return windows.length ? `${windows.length} open window${windows.length === 1 ? '' : 's'}:\n${windows.map(w => `- ${w.id} "${w.title || '(no title)'}" · ${w.app || 'unknown app'}`).join('\n')}`
                : 'No window is open that the accessibility interface can see.';
        }
        const window = await this.window(tool.window, signal);
        if (typeof window === 'string') { return `[desktop] ${window}`; }
        const shown = `"${window.title || window.app}"`;
        if (tool.action === 'read') {
            if (!await this.approve('command', `Desktop: read the window ${shown} of ${window.app} (what it shows goes to the model)`)) { return 'Denied: the user did not approve reading the window'; }
            const read = await this.read(window, 400, signal);
            if (typeof read === 'string') { return `[desktop] ${read}`; }
            const lines = read.elements.filter(e => !(HOLDERS.has(e.role) && !e.name && e.value === undefined && !doing(e).length)).map(elementLine);
            return [`Window ${shown} (${window.app}, ${window.id}): ${lines.length} element${lines.length === 1 ? '' : 's'}. Act on one by its [path] or its name.`, ...lines,
                ...(read.more ? [`… ${read.more} more not read`] : [])].join('\n');
        }
        if (!tool.element) { return '[desktop] Name the element: its [path] from desktop read, or its name.'; }
        const read = await this.read(window, 2000, signal);
        if (typeof read === 'string') { return `[desktop] ${read}`; }
        const element = matchElement(read.elements, tool.element);
        if (typeof element === 'string') { return `[desktop] ${element}`; }
        const what = `${element.role}${element.name ? ` "${element.name}"` : ''}`;
        const description = tool.action === 'type' ? `Desktop: type "${(tool.text ?? '').slice(0, 200)}" into the ${what} in ${shown}` : `Desktop: ${tool.action} the ${what} in ${shown}`;
        if (!await this.approve('command', description)) { return `Denied: the user did not approve the desktop action`; }
        const done = await this.ask<{ ok: boolean; element?: DesktopElement }>({ op: 'act', window: window.id, path: element.path, action: tool.action, text: tool.text ?? '' }, signal);
        if (isError(done)) { return `[desktop] Could not ${tool.action} the ${what}: ${explain(done, this.platform)}`; }
        const after = done.element ? `\nNow: ${elementLine({ ...done.element, path: element.path }).trim()}` : '';
        const verb = { click: 'Clicked', type: 'Typed into', focus: 'Focused', toggle: 'Toggled' }[tool.action as 'click' | 'type' | 'focus' | 'toggle'];
        return `${verb} the ${what} in ${shown}.${after}\nRead the window again to see what else changed.`;
    }

    /** Starts the program to test, without waiting for it; it ends with Codico. Accessibility is on for it. */
    private async open(command: string, signal: AbortSignal): Promise<string> {
        if (!command.trim()) { return '[desktop] Give the command that starts the program.'; }
        // Always asked: a program started this way runs outside the sandbox, with the person's rights.
        if (!await this.approve('command', `Desktop: start the program ${command}\nIt runs as you, outside the sandbox, until Codico ends.`, true)) { return 'Denied: the user did not approve starting the program'; }
        const env: NodeJS.ProcessEnv = { ...this.env, QT_LINUX_ACCESSIBILITY_ALWAYS_ON: '1', QT_ACCESSIBILITY: '1' };
        // Editors and terminals turn accessibility off for what they start (VS Code: NO_AT_BRIDGE=1).
        delete env.NO_AT_BRIDGE;
        if (env.GTK_A11Y === 'none') { delete env.GTK_A11Y; }
        const child = spawn(command, { shell: true, cwd: process.cwd(), env, stdio: 'ignore', windowsHide: false, detached: this.platform !== 'win32' });
        this.started.add(child);
        child.on('exit', () => this.started.delete(child));
        const failed = await new Promise<string | undefined>(resolve => { child.once('error', error => resolve(error.message)); setTimeout(() => resolve(undefined), 300); });
        if (failed) { return `[desktop] Could not start it: ${failed}`; }
        // Its windows, once it shows them (a few seconds at most).
        for (let waited = 0; waited < 8000 && !signal.aborted; waited += 500) {
            await new Promise(resolve => setTimeout(resolve, 500));
            if (child.exitCode !== null) { return `[desktop] It ended at once (exit code ${child.exitCode}).`; }
            const windows = await this.windows(signal);
            if (typeof windows === 'string') { return `Started it (process ${child.pid}), but its windows cannot be seen: ${windows}`; }
            const own = windows.filter(window => window.pid === child.pid || (child.pid !== undefined && descendantOf(window.pid, child.pid)));
            if (own.length) { return `Started it (process ${child.pid}). Its window${own.length === 1 ? '' : 's'}: ${own.map(w => `${w.id} "${w.title || '(no title)'}"`).join(', ')}. Read it with desktop read.`; }
        }
        return `Started it (process ${child.pid}); no window of it can be seen yet. List the windows with desktop windows in a moment.`;
    }

    /** The programs it started end, as Codico does. */
    stopAll(): void {
        for (const child of this.started) {
            if (child.exitCode !== null || !child.pid) { continue; }
            if (this.platform === 'win32') { killWindowsTree(child.pid, true); }
            else { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); } }
        }
        this.started.clear();
    }
}

/** On Linux, whether a process descends from another (a shell started the program). */
function descendantOf(pid: number, ancestor: number): boolean {
    if (process.platform !== 'linux') { return false; }
    let current = pid;
    for (let depth = 0; depth < 6 && current > 1; depth++) {
        try {
            const status = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
            current = Number(status.slice(status.lastIndexOf(')') + 2).split(' ')[1]);
            if (current === ancestor) { return true; }
        } catch { return false; }
    }
    return false;
}
