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

/** Codico's own prompts and notes in a conversation, as opposed to what the user typed. */
const OWN_PROMPT = /^(\[|You are a task planner|The user approved the plan|Continue the task from where)/;

/** The requests the user typed in a conversation, oldest first, as text. */
export function typedRequests(history: ChatMessage[], maxChars = 2000): string[] {
    // Piped input and attached files are appended to a request: they are not what the user typed.
    return history.filter(isUserRequest).map(m => userRequestText(m, maxChars).split(/\n\n\[(?:Piped input|Attached by the user)/)[0])
        .filter(text => !OWN_PROMPT.test(text.trimStart()));
}

/** Keep the initiating request when cutting a long turn. Never resume
 * inside a native or text tool exchange, including in older saved files. */
function sessionTail(history: ChatMessage[]): ChatMessage[] {
    let start = Math.max(0, history.length - MAX_MESSAGES);
    let request: ChatMessage | undefined;
    if (start > 0 && !isUserRequest(history[start])) {
        for (let i = start - 1; i >= 0; i--) {
            if (isUserRequest(history[i])) { request = history[i]; start++; break; }
        }
    }
    while (start < history.length) {
        const message = history[start];
        if (message.role === 'tool' || (message.role === 'user' && /^\[(?:Tool Results|System Verification)\]/.test(messageText(message).trimStart()))) {
            start++;
        } else { break; }
    }
    const tail = history.slice(start);
    if (request && (!tail.length || tail[0].role === 'assistant')) { tail.unshift(request); }
    return tail;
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
        const updated: SavedSession = { ...session, updatedAt: touch ? new Date().toISOString() : session.updatedAt,
            history: sessionTail(session.history) };
        const serialized = JSON.stringify(updated);
        if (Buffer.byteLength(serialized) > MAX_SESSION_BYTES) { throw new Error('Session too large to persist'); }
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
        parsed.history = sessionTail(parsed.history);
        return parsed as SavedSession;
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
