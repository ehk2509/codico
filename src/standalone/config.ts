/**
 * User-level CLI defaults in ~/.codico/config.json. Deliberately user-scoped only: a repository must not
 * be able to redirect your model, endpoint or permissions (a cloned project could otherwise send its code
 * to a server of its choosing).
 */
import { searxngBase } from '../webSearch';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { THEMES } from './tui/theme';

export interface UserConfig {
    model?: string;
    /** The model that writes plans (Plan mode and /plan); the default model does the rest. */
    planModel?: string;
    /** Models for kinds of work (/models); the default model does what has none. */
    explorerModel?: string;
    developerModel?: string;
    testerModel?: string;
    reviewerModel?: string;
    writerModel?: string;
    summaryModel?: string;
    /** When a model fails (down, overloaded, out of credit): the models to go on with, in order, and whether to ask first. */
    fallbackModels?: string[];
    fallback?: 'ask' | 'auto' | 'off';
    ollamaUrl?: string;
    maxSteps?: number;
    /** Seconds a command may run before it is stopped. */
    commandTimeout?: number;
    effort?: 'low' | 'medium' | 'high';
    verbose?: boolean;
    notify?: boolean;
    /** File paths in the transcript open in: VS Code, the system's default app, or are plain text. */
    links?: 'vscode' | 'file' | 'off';
    /** The most tokens one request may use, and one agent of /team; the most dollars a session may cost. Codico asks before going further. */
    tokenBudget?: number;
    agentTokenBudget?: number;
    costBudget?: number;
    /** How many agents may work at once (/team). */
    maxAgents?: number;
    /** 'auto': Codico may start other agents by itself; 'ask': only when asked with /team. */
    team?: 'ask' | 'auto';
    /** Which commands run in the operating system's sandbox: those nobody approved (default), every one, or none. */
    sandbox?: 'unattended' | 'always' | 'off';
    /** Sandboxed commands may reach the network (default true). */
    sandboxNetwork?: boolean;
    /** More folders sandboxed commands may write to. */
    sandboxWritable?: string[];
    /** Language servers (TypeScript, Python, Go, Rust, C/C++): asked once a session for each (default), started alone, or never. */
    languageServers?: 'ask' | 'auto' | 'off';
    /** After a request that changed code, the reviewer model reads the whole change and Codico fixes what it finds. */
    autoReview?: 'on' | 'off';
    /** The side panel's share of the terminal's width, in percent (dragging its edge sets it). */
    panelWidth?: number;
    /** Where web searches go: auto (searxngUrl if set, else Brave with BRAVE_SEARCH_API_KEY, else DuckDuckGo), or one of them. */
    webSearch?: 'auto' | 'duckduckgo' | 'brave' | 'searxng';
    /** The address of a SearXNG instance (one's own search engine, free and without a key). */
    searxngUrl?: string;
    /** How the chat uses the terminal: 'compact' (in it), 'standard' (a screen of its own with a side panel), 'advanced' (more in the panel), 'auto' (standard in a large terminal). */
    layout?: 'compact' | 'standard' | 'advanced' | 'auto';
    /** The wheel scrolls and clicks work in the standard and advanced layouts (default true). */
    mouse?: boolean;
    /** Colours (tui/theme.ts); 'auto' takes the light or the dark one to suit the terminal's background. */
    theme?: string;
    /** An accent of one's own, over the theme's (#rrggbb). */
    accent?: string;
    /** Models marked with a star: listed first, and what Alt+M goes through. */
    favoriteModels?: string[];
}

export const CONFIG_KEYS: Record<keyof UserConfig, string> = {
    model: 'Default model ID (e.g. ollama/qwen2.5-coder:7b, direct:anthropic/claude-sonnet-5-5)',
    planModel: 'Model that writes plans (Plan mode and /plan); the default model carries them out',
    explorerModel: 'Model that explores and reports (helpers and explorer agents)',
    developerModel: 'Model of developer agents (/team)',
    testerModel: 'Model of tester agents (/team)',
    reviewerModel: 'Model that reviews (/review, reviewer agents)',
    writerModel: 'Model that writes documentation (writer agents)',
    summaryModel: 'Model that summarises long conversations and writes rules',
    fallbackModels: 'Models to go on with when one fails, in order, with commas between them',
    fallback: 'When a model fails: ask (which to go on with), auto (the next of fallbackModels) or off',
    ollamaUrl: 'Base URL of a local Ollama / OpenAI-compatible server',
    maxSteps: 'Default max model requests per turn (1-100, default 50)',
    commandTimeout: 'Seconds a command may run before it is stopped (1-3600, default 120)',
    effort: 'How hard the model thinks: low, medium or high (default medium)',
    verbose: 'Show full tool output in the transcript (true/false)',
    notify: 'Notify you (desktop notification and bell) when a long task ends, an approval waits or a command runs long (true/false)',
    links: 'Clickable file paths: vscode (open in VS Code), file (default app) or off (default: vscode when installed)',
    tokenBudget: 'The most tokens one request may use; Codico stops and asks before going further (e.g. 500000)',
    agentTokenBudget: 'The most tokens one agent of /team may use for a task (e.g. 300000)',
    costBudget: 'The most dollars a session may cost, where the provider reports costs; Codico asks before going further (e.g. 2.5)',
    maxAgents: 'How many agents may work at once with /team (1-8, default 4)',
    team: 'Other agents: ask (only when you use /team) or auto (Codico starts them itself when a task has independent parts)',
    sandbox: 'Commands in the sandbox, which can write only in the project, package caches and temporary folders: unattended (those nobody approved, the default), always or off',
    sandboxNetwork: 'Sandboxed commands may reach the network (true/false, default true)',
    sandboxWritable: 'More folders sandboxed commands may write to, with commas between them',
    languageServers: 'Language servers that check each change and find definitions: ask (once a session for each language, the default), auto (start them alone, in the sandbox) or off',
    panelWidth: 'The side panel\'s share of the terminal\'s width, in percent from 15 to 60 (or drag its edge with the mouse)',
    webSearch: 'Where web searches go: auto (your SearXNG if set, else Brave with BRAVE_SEARCH_API_KEY, else DuckDuckGo), duckduckgo, brave or searxng',
    searxngUrl: 'The address of your SearXNG instance, a free search engine you run (e.g. http://localhost:8888); its JSON format must be on',
    autoReview: 'After a request that changed code, the reviewer model (reviewerModel, or the main one) reads the whole change and Codico fixes the problems it finds: on (the default) or off',
    layout: 'How the chat uses the terminal: compact, standard (with a side panel), advanced (more in the panel) or auto',
    mouse: 'Wheel and clicks in the standard and advanced layouts; hold shift to select text (true/false, default true)',
    theme: `Colours: auto (light or dark, to suit the terminal), ${THEMES.map(theme => theme.id).join(', ')}`,
    accent: 'An accent colour of your own, as #rrggbb',
    favoriteModels: 'Favourite models, with commas between them (tab in /model marks one)',
};

export function configFile(home = os.homedir()): string {
    return process.env.CODICO_CONFIG || path.join(home, '.codico', 'config.json');
}

function validate(key: string, value: unknown): unknown {
    switch (key) {
        case 'links':
            if (value === 'vscode' || value === 'file' || value === 'off') { return value; }
            throw new Error('links must be vscode, file or off');
        case 'webSearch':
            if (value === 'auto' || value === 'duckduckgo' || value === 'brave' || value === 'searxng') { return value; }
            throw new Error('webSearch must be auto, duckduckgo, brave or searxng');
        case 'searxngUrl': {
            const base = searxngBase(String(value));
            if (!base) { throw new Error('searxngUrl must be an http(s) address, such as http://localhost:8888'); }
            return base;
        }
        case 'panelWidth': {
            const n = typeof value === 'number' ? value : Number(String(value).replace(/%$/, ''));
            if (!Number.isInteger(n) || n < 15 || n > 60) { throw new Error('panelWidth must be a whole percent from 15 to 60'); }
            return n;
        }
        case 'autoReview':
            if (value === 'on' || value === 'off') { return value; }
            throw new Error('autoReview must be on or off');
        case 'languageServers':
            if (value === 'ask' || value === 'auto' || value === 'off') { return value; }
            throw new Error('languageServers must be ask, auto or off');
        case 'sandbox':
            if (value === 'unattended' || value === 'always' || value === 'off') { return value; }
            throw new Error('sandbox must be unattended, always or off');
        case 'sandboxWritable': {
            const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : undefined;
            if (!list || list.some(item => typeof item !== 'string')) { throw new Error('sandboxWritable must be folders with commas between them'); }
            const folders = [...new Set((list as string[]).map(item => item.trim()).filter(Boolean))];
            if (folders.some(folder => !/^(?:~|\/|[A-Za-z]:[\\/])/.test(folder))) { throw new Error('sandboxWritable takes whole paths, such as ~/.local or /opt/data'); }
            return folders.slice(0, 20);
        }
        case 'tokenBudget': case 'agentTokenBudget': {
            const n = typeof value === 'number' ? value : Number(String(value).replace(/[_,\s]/g, '').replace(/k$/i, '000').replace(/m$/i, '000000'));
            if (!Number.isInteger(n) || n < 1000) { throw new Error(`${key} must be a whole number of tokens, 1000 or more (such as 500000 or 500k)`); }
            return n;
        }
        case 'costBudget': {
            const n = typeof value === 'number' ? value : Number(String(value).replace(/^\$/, ''));
            if (!Number.isFinite(n) || n <= 0) { throw new Error('costBudget must be an amount of dollars above 0, such as 2.5'); }
            return Math.round(n * 100) / 100;
        }
        case 'maxAgents': {
            const n = typeof value === 'number' ? value : Number(value);
            if (!Number.isInteger(n) || n < 1 || n > 8) { throw new Error('maxAgents must be a whole number from 1 to 8'); }
            return n;
        }
        case 'team':
            if (value === 'ask' || value === 'auto') { return value; }
            throw new Error('team must be ask or auto');
        case 'layout':
            if (value === 'compact' || value === 'standard' || value === 'advanced' || value === 'auto') { return value; }
            throw new Error('layout must be compact, standard, advanced or auto');
        case 'theme':
            if (value === 'auto' || THEMES.some(theme => theme.id === value)) { return value; }
            throw new Error(`theme must be auto, ${THEMES.map(theme => theme.id).join(', ')}`);
        case 'accent':
            if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())) { return value.trim().toLowerCase(); }
            throw new Error('accent must be a colour such as #6ea8fe');
        case 'favoriteModels': {
            const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : undefined;
            if (!list || list.some(item => typeof item !== 'string')) { throw new Error('favoriteModels must be model IDs with commas between them'); }
            return [...new Set((list as string[]).map(item => item.trim()).filter(Boolean))].slice(0, 50);
        }
        case 'fallback':
            if (value === 'ask' || value === 'auto' || value === 'off') { return value; }
            throw new Error('fallback must be ask, auto or off');
        case 'fallbackModels': {
            const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : undefined;
            if (!list || list.some(item => typeof item !== 'string')) { throw new Error('fallbackModels must be model IDs with commas between them'); }
            return [...new Set((list as string[]).map(item => item.trim()).filter(Boolean))].slice(0, 10);
        }
        case 'model': case 'ollamaUrl': case 'planModel': case 'explorerModel': case 'developerModel': case 'testerModel': case 'reviewerModel': case 'writerModel': case 'summaryModel':
            if (typeof value !== 'string' || !value.trim()) { throw new Error(`${key} must be a non-empty string`); }
            if (key === 'ollamaUrl' && !/^https?:\/\//i.test(value)) { throw new Error('ollamaUrl must start with http:// or https://'); }
            return value.trim();
        case 'maxSteps': {
            const n = typeof value === 'number' ? value : Number(value);
            if (!Number.isInteger(n) || n < 1 || n > 100) { throw new Error('maxSteps must be an integer from 1 to 100'); }
            return n;
        }
        case 'commandTimeout': {
            const n = typeof value === 'number' ? value : Number(value);
            if (!Number.isInteger(n) || n < 1 || n > 3600) { throw new Error('commandTimeout must be a whole number of seconds from 1 to 3600'); }
            return n;
        }
        case 'effort':
            if (value === 'low' || value === 'medium' || value === 'high') { return value; }
            throw new Error('effort must be low, medium or high');
        case 'verbose': case 'notify': case 'mouse': case 'sandboxNetwork':
            if (typeof value === 'boolean') { return value; }
            if (value === 'true' || value === 'false') { return value === 'true'; }
            throw new Error(`${key} must be true or false`);
        default:
            throw new Error(`Unknown config key "${key}". Keys: ${Object.keys(CONFIG_KEYS).join(', ')}`);
    }
}

export function loadUserConfig(file = configFile()): { config: UserConfig; warning?: string } {
    let raw: string;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return { config: {} }; }
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const config: UserConfig = {};
        for (const [key, value] of Object.entries(parsed ?? {})) {
            if (!(key in CONFIG_KEYS)) { continue; }
            (config as Record<string, unknown>)[key] = validate(key, value);
        }
        return { config };
    } catch (error) {
        return { config: {}, warning: `Ignoring ${file}: ${(error as Error).message}` };
    }
}

/** Whether a person sees a hint for the first time; it is not shown to them again (~/.codico/seen.json). */
export function firstTime(hint: string): boolean {
    const file = path.join(path.dirname(configFile()), 'seen.json');
    let seen: string[] = [];
    try { const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(saved)) { seen = saved.filter((item): item is string => typeof item === 'string'); } } catch { /* none yet */ }
    if (seen.includes(hint)) { return false; }
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify([...seen, hint].slice(-100)) + '\n', { mode: 0o600 });
        return true;
    } catch { return false; }   // not again each time where it cannot be kept
}

type Mode = string;

/**
 * What the user chose for one folder, kept in ~/.codico/workspaces.json (never in the project, so a
 * cloned repository cannot choose it for them).
 */
export interface WorkspaceSettings {
    /** The chat mode chosen last. */
    mode?: Mode;
    /** Instruction and rule files turned off with /rules (their names as /rules lists them). */
    disabledRules?: string[];
    /** Kinds of action approved without asking (/permissions). */
    approvals?: string[];
    /** Commands that run without asking: a whole command, or one with any arguments (`npm test *`). */
    commands?: string[];
    /** MCP servers turned off with /mcp. */
    disabledMcp?: string[];
    updatedAt?: string;
}

function workspacesFile(): string { return path.join(path.dirname(configFile()), 'workspaces.json'); }

function workspaceKey(cwd: string): string {
    let real = cwd;
    try { real = fs.realpathSync(cwd); } catch { /* keep as given */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
}

const stringList = (value: unknown, longest = 300): string[] | undefined =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length <= longest).slice(0, 200) : undefined;

/** The settings saved for this folder (empty when there are none or the file cannot be read). */
export function workspaceSettings(cwd: string): WorkspaceSettings {
    try {
        const all = JSON.parse(fs.readFileSync(workspacesFile(), 'utf8')) as Record<string, Record<string, unknown>>;
        const saved = all[workspaceKey(cwd)];
        if (!saved || typeof saved !== 'object') { return {}; }
        const mode = typeof saved.mode === 'string' && /^[a-z]{2,12}$/.test(saved.mode) ? saved.mode : undefined;
        return { mode, disabledRules: stringList(saved.disabledRules), approvals: stringList(saved.approvals), commands: stringList(saved.commands, 500), disabledMcp: stringList(saved.disabledMcp) };
    } catch { return {}; }
}

/** Change some of this folder's settings; the others stay. A convenience: failures are ignored. */
export function updateWorkspaceSettings(cwd: string, change: Partial<WorkspaceSettings>): void {
    const file = workspacesFile();
    let all: Record<string, WorkspaceSettings> = {};
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new file */ }
    if (!all || typeof all !== 'object' || Array.isArray(all)) { all = {}; }
    const key = workspaceKey(cwd);
    const next: WorkspaceSettings = { ...(all[key] ?? {}), ...change, updatedAt: new Date().toISOString() };
    for (const name of Object.keys(next) as (keyof WorkspaceSettings)[]) {
        const value = next[name];
        if (value === undefined || (Array.isArray(value) && !value.length)) { delete next[name]; }
    }
    all[key] = next;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(temp, file);
    } catch { /* a convenience only */ }
}

/** The permission mode the user chose for this folder in an earlier chat, if any. */
export function workspaceMode(cwd: string): Mode | undefined {
    return workspaceSettings(cwd).mode;
}

/** Remember the folder's mode (every action still asks for approval; this only sets what may be asked). */
export function rememberWorkspaceMode(cwd: string, mode: Mode): void {
    updateWorkspaceSettings(cwd, { mode });
}

export function setUserConfig(key: string, value: string | undefined, file = configFile()): UserConfig {
    const { config, warning } = loadUserConfig(file);
    if (warning) { throw new Error(warning); }
    if (value === undefined) { delete (config as Record<string, unknown>)[key]; }
    else { (config as Record<string, unknown>)[key] = validate(key, value); }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
    return config;
}
