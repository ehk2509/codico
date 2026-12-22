/** Private, workspace-scoped history for the standalone terminal agent. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import type { ChatMessage } from '../openRouterClient';
import { isUserRequest, messageText, userRequestText } from '../historyCompaction';

const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGES = 300;
const SESSION_ID = /^[a-f0-9-]{36}$/i;
/** Longest request kept to put back in the box (/rewind). */
const MAX_TYPED = 20_000;

/** Codico's own prompts and notes in a conversation, as opposed to what the user typed. */
const OWN_PROMPT = /^(\[|You are a task planner|The user approved the plan|Continue the task from where)/;

/** The requests the user typed in a conversation, oldest first, as text. */
export function typedRequests(history: ChatMessage[], maxChars = 2000): string[] {
    // Piped input and attached files are appended to a request: they are not what the user typed.
    return history.filter(isUserRequest).map(m => userRequestText(m, maxChars).split(/\n\n\[(?:Piped input|Attached by the user)/)[0])
        .filter(text => !OWN_PROMPT.test(text.trimStart()));
}

/**
 * A request of the conversation, for /rewind, /undo and /diff: what was typed, where the conversation
 * stood before it (messages), and the checkpoint of the files taken before it.
 */
export interface RequestMark { label: string; typed?: string; history?: number; snapshot?: string; at: number }

/** Keep the initiating request when cutting a long turn. Never resume
 * inside a native or text tool exchange, including in older saved files.
 * `place` gives the new position of a message (undefined: it was cut). */
function sessionTail(history: ChatMessage[]): { history: ChatMessage[]; place: (index: number) => number | undefined } {
    let start = Math.max(0, history.length - MAX_MESSAGES);
    let request: number | undefined;
    if (start > 0 && !isUserRequest(history[start])) {
        for (let i = start - 1; i >= 0; i--) {
            if (isUserRequest(history[i])) { request = i; start++; break; }
        }
    }
    while (start < history.length) {
        const message = history[start];
        if (message.role === 'tool' || (message.role === 'user' && /^\[(?:Tool Results|System Verification)\]/.test(messageText(message).trimStart()))) {
            start++;
        } else { break; }
    }
    const tail = history.slice(start);
    const kept = request !== undefined && (!tail.length || tail[0].role === 'assistant') ? request : undefined;
    if (kept !== undefined) { tail.unshift(history[kept]); }
    return { history: tail, place: index => index === kept ? 0 : index >= start ? index - start + (kept !== undefined ? 1 : 0) : undefined };
}

/** The part of a conversation that is kept, with its requests where they are in it now. */
function trimmed(session: SavedSession): SavedSession {
    const { history, place } = sessionTail(session.history);
    // A very long request (pasted logs) is in the history already: not kept twice.
    const marks = session.marks?.map(mark => ({ ...mark, typed: (mark.typed?.length ?? 0) > MAX_TYPED ? undefined : mark.typed, history: mark.history === undefined ? undefined : place(mark.history) }))
        .filter(mark => mark.history !== undefined || mark.snapshot);
    // The requests keep their place in the history that is kept; those cut from it have none.
    const timeline = session.timeline?.slice(-MAX_TIMELINE).map(entry => entry.kind === 'you' && entry.place !== undefined ? { ...entry, place: place(entry.place) } : entry);
    return { ...session, history, ...(marks ? { marks: marks.slice(-MAX_MESSAGES) } : {}), ...(timeline ? { timeline } : {}) };
}

/** Marks read from a file: only what they may hold. */
function validMarks(value: unknown): RequestMark[] | undefined {
    if (!Array.isArray(value)) { return undefined; }
    const text = (item: unknown, max: number): string | undefined => typeof item === 'string' ? item.slice(0, max) : undefined;
    return (value as Partial<RequestMark>[]).filter(mark => mark && typeof mark === 'object' && typeof mark.label === 'string' && Number.isFinite(mark.at)).map(mark => ({
        label: text(mark.label, 200)!, typed: text(mark.typed, MAX_TYPED), at: mark.at!,
        history: Number.isInteger(mark.history) && mark.history! >= 0 ? mark.history : undefined,
        snapshot: /^[0-9a-f]{40,64}$/.test(mark.snapshot ?? '') ? mark.snapshot : undefined,
    }));
}

/** Checkpoints are kept for a week: an older one is no longer there to go back to. */
const SNAPSHOT_AGE_MS = 7 * 86_400_000;

/**
 * The requests of a conversation that is continued: those of its history (also when it was saved before
 * marks were kept), with the checkpoints that are still there.
 */
export function restoredMarks(session: SavedSession, label: (text: string) => string, now = Date.now()): RequestMark[] {
    const at = Date.parse(session.updatedAt) || now;
    const saved = (session.marks ?? []).map(mark => now - mark.at > SNAPSHOT_AGE_MS ? { ...mark, snapshot: undefined } : mark);
    const byPlace = new Map(saved.filter(mark => mark.history !== undefined).map(mark => [mark.history!, mark]));
    const fromHistory = session.history.flatMap((message, index): RequestMark[] => {
        const mark = byPlace.get(index);
        if (mark) { return [mark]; }
        if (!isUserRequest(message)) { return []; }
        const typed = typedRequests([message])[0];
        return [{ label: label(typed ?? userRequestText(message, 200)), typed, history: index, at }];
    });
    // Requests that were summarised since: their files can still be put back.
    return [...saved.filter(mark => mark.history === undefined && mark.snapshot), ...fromHistory];
}

export interface SavedSession {
    version: 1;
    id: string;
    workspace: string;
    model: string;
    updatedAt: string;
    history: ChatMessage[];
    /** A name the user gave the conversation (codico history rename). */
    title?: string;
    /** Marked as a favourite (codico history star): listed first. */
    starred?: boolean;
    /** Its requests, so it can still be gone back in when it is continued. */
    marks?: RequestMark[];
    /** What the conversation view showed, with when each part happened: /timeline and codico history replay. */
    timeline?: TimelineEntry[];
}

/** A part of a conversation as it is saved; `at`: when it happened (milliseconds), 0 when not known. */
export type TimelineEntry =
    | { kind: 'you'; text: string; at: number; place?: number; tokens?: number }
    | { kind: 'codico'; text: string; at: number }
    | { kind: 'step'; title: string; summary: string; output: string; diff: boolean; failed: boolean; at: number; seconds: number; tool?: string }
    | { kind: 'note'; text: string; at: number; warn?: boolean };

const MAX_TIMELINE = 600;

/** Saved parts read from a file: only what they may hold. */
function validTimeline(value: unknown): TimelineEntry[] | undefined {
    if (!Array.isArray(value)) { return undefined; }
    const text = (item: unknown, max: number): string => typeof item === 'string' ? item.slice(0, max) : '';
    const time = (item: unknown): number => typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : 0;
    return value.slice(-MAX_TIMELINE).flatMap((raw): TimelineEntry[] => {
        if (!raw || typeof raw !== 'object') { return []; }
        const entry = raw as Record<string, unknown>;
        const at = time(entry.at);
        switch (entry.kind) {
            case 'you': return [{ kind: 'you', text: text(entry.text, 4100), at, ...(Number.isInteger(entry.place) && (entry.place as number) >= 0 ? { place: entry.place as number } : {}), ...(time(entry.tokens) ? { tokens: time(entry.tokens) } : {}) }];
            case 'codico': return [{ kind: 'codico', text: text(entry.text, 20_100), at }];
            case 'note': return [{ kind: 'note', text: text(entry.text, 2100), at, ...(entry.warn === true ? { warn: true } : {}) }];
            case 'step': return [{ kind: 'step', title: text(entry.title, 200), summary: text(entry.summary, 200), output: text(entry.output, 3100), diff: entry.diff === true, failed: entry.failed === true, at, seconds: time(entry.seconds),
                ...(typeof entry.tool === 'string' && /^[\w-]{1,40}$/.test(entry.tool) ? { tool: entry.tool } : {}) }];
            default: return [];
        }
    });
}

/** What a session list shows: when, which model, and a name (its title, or what was last asked). */
export interface SessionSummary { id: string; model: string; updatedAt: string; title: string; requests: number; starred: boolean }

/** A conversation that mentions what was searched for, with the line that does. */
export interface SessionMatch extends SessionSummary { excerpt: string }

/** The list entry of a conversation: its title (or what was last asked), how many requests, starred or not. */
export function summarize(session: SavedSession): SessionSummary {
    const asked = typedRequests(session.history, 120);
    const title = session.title?.trim() || (asked.length ? asked[asked.length - 1].replace(/\s+/g, ' ').trim() : '(empty)');
    return { id: session.id, model: session.model, updatedAt: session.updatedAt, title, requests: asked.length, starred: !!session.starred };
}

export class SessionStore {
    readonly root: string;
    readonly workspace: string;

    constructor(workspace: string, baseDir: string = path.join(os.homedir(), '.codico', 'sessions')) {
        this.workspace = fs.realpathSync(workspace);
        const digest = createHash('sha256').update(process.platform === 'win32' ? this.workspace.toLowerCase() : this.workspace).digest('hex').slice(0, 24);
        this.root = path.join(baseDir, digest);
    }

    private ensureDir(): void {
        // A symlink in the private session hierarchy could redirect the files elsewhere.
        const parent = path.dirname(this.root);
        if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) {
            throw new Error('Session parent cannot be a symlink');
        }
        fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(this.root).isDirectory()) { throw new Error('Session directory must not be a symlink'); }
        if (process.platform !== 'win32') { fs.chmodSync(this.root, 0o700); }
    }

    private file(id: string): string {
        if (!SESSION_ID.test(id)) { throw new Error('Invalid session ID'); }
        return path.join(this.root, id + '.json');
    }

    create(model: string): SavedSession {
        return { version: 1, id: randomUUID(), workspace: this.workspace, model, updatedAt: new Date().toISOString(), history: [] };
    }

    /** `touch: false` keeps the conversation's time (a rename or a star is not new activity). */
    save(session: SavedSession, touch = true): void {
        if (session.workspace !== this.workspace || session.version !== 1) { throw new Error('Session workspace mismatch'); }
        const target = this.file(session.id);
        this.ensureDir();
        const updated: SavedSession = { ...trimmed(session), updatedAt: touch ? new Date().toISOString() : session.updatedAt };
        let serialized = JSON.stringify(updated);
        if (Buffer.byteLength(serialized) > MAX_SESSION_BYTES) {
            // Images are what makes a conversation this large: it is kept without them.
            serialized = JSON.stringify({ ...updated, history: updated.history.map(message => Array.isArray(message.content)
                ? { ...message, content: message.content.map(part => part.type === 'text' ? part.text : '[an image was here]').join('\n') } : message) });
        }
        if (Buffer.byteLength(serialized) > MAX_SESSION_BYTES) { throw new Error('This conversation is too long to be saved'); }
        const temp = path.join(this.root, '.' + randomUUID() + '.tmp');
        try {
            fs.writeFileSync(temp, serialized, { mode: 0o600, flag: 'wx' });
            fs.renameSync(temp, target);
            if (process.platform !== 'win32') { fs.chmodSync(target, 0o600); }
        } finally {
            try { fs.unlinkSync(temp); } catch { /* already renamed */ }
        }
    }

    load(id: string): SavedSession {
        const filename = this.file(id);
        const stat = fs.lstatSync(filename);
        if (!stat.isFile() || stat.size > MAX_SESSION_BYTES) { throw new Error('Invalid session file'); }
        const parsed = JSON.parse(fs.readFileSync(filename, 'utf8')) as Partial<SavedSession>;
        if (parsed.version !== 1 || parsed.id !== id || parsed.workspace !== this.workspace ||
            typeof parsed.model !== 'string' || !Array.isArray(parsed.history) || parsed.history.length > MAX_MESSAGES) {
            throw new Error('Invalid or foreign session data');
        }
        for (const message of parsed.history) {
            if (!message || !['system','user','assistant','tool'].includes(message.role) ||
                !(typeof message.content === 'string' || Array.isArray(message.content))) {
                throw new Error('Malformed session message');
            }
        }
        parsed.marks = validMarks(parsed.marks);
        parsed.timeline = validTimeline(parsed.timeline);
        return trimmed(parsed as SavedSession);
    }

    list(): SessionSummary[] {
        if (!fs.existsSync(this.root)) { return []; }
        this.ensureDir();
        const result: SessionSummary[] = [];
        // Sort by saved timestamp before applying the display limit: otherwise
        // newer sessions past the first 300 directory entries become invisible.
        for (const name of fs.readdirSync(this.root).filter(x => SESSION_ID.test(x.replace(/\.json$/, '')) && x.endsWith('.json'))) {
            try {
                const session = this.load(name.slice(0, -5));
                result.push(summarize(session));
            } catch { /* ignore corrupt sessions */ }
        }
        return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 300);
    }

    /**
     * Conversations that mention every word searched for (in their title, what was asked or what was
     * answered, case ignored), newest first, each with the line where it first appears.
     */
    search(query: string): SessionMatch[] {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length) { return []; }
        const found: SessionMatch[] = [];
        for (const summary of this.list()) {
            let session: SavedSession;
            try { session = this.load(summary.id); } catch { continue; }
            const texts = [session.title ?? '', ...typedRequests(session.history, 4000),
                ...session.history.filter(m => m.role === 'assistant').map(m => messageText(m).slice(0, 8000))];
            const all = texts.join('\n').toLowerCase();
            if (!words.every(word => all.includes(word))) { continue; }
            const line = texts.join('\n').split('\n').find(l => l.toLowerCase().includes(words[0])) ?? '';
            found.push({ ...summary, excerpt: line.replace(/\s+/g, ' ').trim().slice(0, 160) });
        }
        return found;
    }

    latest(): SavedSession | undefined {
        const id = this.list()[0]?.id;
        return id ? this.load(id) : undefined;
    }

    /** The saved session whose id starts with the given prefix (at least 4 characters). */
    find(prefix: string): SavedSession | undefined {
        const wanted = prefix.trim().toLowerCase();
        if (wanted.length < 4) { return undefined; }
        const match = this.list().filter(s => s.id.toLowerCase().startsWith(wanted));
        return match.length === 1 ? this.load(match[0].id) : undefined;
    }

    remove(id: string): void {
        if (!fs.existsSync(this.root)) { return; }
        fs.unlinkSync(this.file(id));
    }
}
