/**
 * A copy of the project for an agent to change on its own, while others change theirs. It starts from the
 * folder as it is, uncommitted work included, and lives in Codico's own checkpoint repository: the
 * project's .git is not used, and there is nothing in the copy to push to. What the agent did is brought
 * into the project file by file: a file changed on both sides is merged, and nothing is written when any
 * of them cannot be.
 */
import { isUtf8 } from 'node:buffer';
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { git, GitResult } from '../backgroundGit';
import type { FileStat } from '../checkpointGit';
import type { Checkpoints } from './checkpoints';

/** The person's git settings (signing, line endings) have no say in the copies. */
const OWN = ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false',
    '-c', 'user.name=Codico', '-c', 'user.email=codico@localhost', '-c', 'advice.detachedHead=false', '-c', 'gc.auto=0'];
/** Installed packages are not part of a copy: it uses the project's. */
const LINKED = ['node_modules', '.venv', 'venv'];
const MAX_LINKED_PACKAGES = 60;
const NOT_LINKED = LINKED.flatMap(name => [`:(exclude,glob)**/${name}`, `:(exclude,glob)**/${name}/**`]);

interface Change { status: string; path: string }
/** What a merge of one file came to: its new content (undefined: it is deleted), or that it cannot be merged. */
type Merged = { content?: Buffer; mode?: number } | 'same' | 'conflict';

const read = (file: string): Buffer | undefined => {
    try { return fs.lstatSync(file).isFile() ? fs.readFileSync(file) : undefined; } catch { return undefined; }
};
const isLink = (file: string): boolean => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };
const same = (a: Buffer | undefined, b: Buffer | undefined): boolean => a === undefined || b === undefined ? a === b : a.equals(b);

export class ProjectCopy {
    private readonly project: string;
    private readonly store: string;
    /** Keeps what the copy started from while the copy is there. */
    private readonly ref: string;

    private constructor(readonly folder: string, private readonly checkpoints: Pick<Checkpoints, 'cwd' | 'store' | 'now'>, private base: string) {
        this.project = checkpoints.cwd;
        this.store = checkpoints.store;
        this.ref = `refs/codico/agents/${path.basename(folder)}`;
    }

    /** A new copy in `folder`; `from`: with the work of another copy in it. */
    static async create(checkpoints: Checkpoints, folder: string, from?: ProjectCopy): Promise<ProjectCopy | { error: string }> {
        const start = from ? await from.commit() : await checkpoints.now();
        if (!start) { return { error: 'a copy of the project could not be made: it needs git to be installed' }; }
        await fs.promises.mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
        const copy = new ProjectCopy(folder, checkpoints, start);
        await copy.startFrom(start);
        const made = await copy.inStore(['worktree', 'add', '--detach', folder, start]);
        if (!made.ok) { return { error: `a copy of the project could not be made: ${made.stderr.trim().split('\n').pop() ?? 'git failed'}` }; }
        copy.link();
        return copy;
    }

    /** The copy another Codico left behind, to save its work and remove it; undefined when it is gone. */
    static async reopen(folder: string, of: { cwd: string; store: string }): Promise<ProjectCopy | undefined> {
        if (!fs.existsSync(folder) || !fs.existsSync(of.store)) { return undefined; }
        const copy = new ProjectCopy(folder, { ...of, now: async () => undefined }, '');
        const base = await copy.inCopy(['rev-parse', '--verify', copy.ref]);
        if (!base.ok) { return undefined; }
        copy.base = base.stdout.trim();
        return copy;
    }

    /**
     * The copy's git work, one piece at a time. Two at once would each stage the copy: one finds the index locked,
     * and what it then compares misses the files (a count of the agent's files while its work is kept or comes in).
     */
    private queue: Promise<unknown> = Promise.resolve();
    private inTurn<T>(work: () => Promise<T>): Promise<T> {
        const next = this.queue.then(work, work);
        this.queue = next.catch(() => undefined);
        return next;
    }

    private get own(): string[] { return [...OWN, '-c', `core.hooksPath=${path.join(this.store, 'no-hooks')}`]; }
    private inStore(args: string[]): Promise<GitResult> { return git(path.dirname(this.store), [`--git-dir=${this.store}`, ...this.own, ...args], 300_000); }
    private inCopy(args: string[]): Promise<GitResult> { return git(this.folder, [...this.own, ...args], 120_000); }

    private async startFrom(commit: string): Promise<void> {
        this.base = commit;
        await this.inStore(['update-ref', this.ref, commit]);
    }

    /** Installed packages of the project, linked into the copy: next to each package.json, and at the top. */
    private link(): void {
        const folders = new Set(['.']);
        const look = (relative: string, depth: number): void => {
            if (depth > 3 || folders.size > MAX_LINKED_PACKAGES) { return; }
            let entries: fs.Dirent[];
            try { entries = fs.readdirSync(path.join(this.folder, relative), { withFileTypes: true }); } catch { return; }
            if (entries.some(entry => entry.name === 'package.json')) { folders.add(relative); }
            for (const entry of entries) { if (entry.isDirectory() && !entry.name.startsWith('.')) { look(path.join(relative, entry.name), depth + 1); } }
        };
        look('.', 0);
        for (const folder of folders) {
            for (const name of LINKED) {
                const source = path.join(this.project, folder, name);
                const target = path.join(this.folder, folder, name);
                try { if (fs.statSync(source).isDirectory() && !fs.existsSync(target)) { fs.symlinkSync(source, target, 'junction'); } } catch { /* none, or links are not allowed here */ }
            }
        }
    }

    /** Take the copy as it is now into its index, new files included. */
    private stage(): Promise<GitResult> { return this.inCopy(['add', '--all', '--', '.', ...NOT_LINKED]); }

    private async changed(): Promise<Change[]> {
        await this.stage();
        const list = await this.inCopy(['diff', '--cached', '--name-status', '--no-renames', '-z', this.base]);
        if (!list.ok) { throw new Error('git could not compare the copy with where it started'); }
        const parts = list.stdout.split('\0').filter(Boolean);
        const changes: Change[] = [];
        for (let i = 0; i + 1 < parts.length; i += 2) { changes.push({ status: parts[i], path: parts[i + 1] }); }
        return changes;
    }

    /** What the agent changed since it started: git's diff, and the lines per file. */
    changes(): Promise<{ patch: string; files: FileStat[] }> { return this.inTurn(() => this.changesNow()); }
    private async changesNow(): Promise<{ patch: string; files: FileStat[] }> {
        await this.stage();
        const patch = await this.inCopy(['diff', '--cached', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', this.base]);
        const numbers = await this.inCopy(['diff', '--cached', '--numstat', '--no-renames', '-z', this.base]);
        const files = numbers.stdout.split('\0').filter(Boolean).flatMap(entry => {
            const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
            return match ? [{ path: match[3], added: Number(match[1]) || 0, removed: Number(match[2]) || 0 }] : [];
        });
        return { patch: patch.stdout, files };
    }

    /** A file as a commit has it, byte for byte; undefined: it does not have it. */
    private at(commit: string, file: string): Promise<Buffer | undefined> {
        return new Promise(resolve => {
            cp.execFile('git', [`--git-dir=${this.store}`, 'cat-file', 'blob', `${commit}:${file}`], { cwd: path.dirname(this.store), encoding: 'buffer', maxBuffer: 100 * 1024 * 1024, windowsHide: true },
                (error, stdout) => resolve(error ? undefined : stdout));
        });
    }

    /** One file of both sides, measured against what they started from. `marks`: conflicts are written into it instead of refused. */
    private async merge(file: string, base: string, mine: string, theirs: string, marks = false): Promise<Merged> {
        const mineFile = path.join(mine, file);
        const theirFile = path.join(theirs, file);
        if (isLink(mineFile) || isLink(theirFile)) { return 'conflict'; }
        const [ours, other, before] = [read(mineFile), read(theirFile), await this.at(base, file)];
        if (same(ours, other) || same(other, before)) { return 'same'; }
        const mode = other && fs.statSync(theirFile).mode;
        if (same(ours, before)) { return { content: other, mode }; }
        if (!ours || !other || ![ours, other, before ?? Buffer.alloc(0)].every(text => isUtf8(text) && !text.includes(0))) { return 'conflict'; }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-merge-'));
        try {
            const names = ['now', 'start', 'agent'].map(name => path.join(dir, name));
            [ours, before ?? Buffer.alloc(0), other].forEach((text, i) => fs.writeFileSync(names[i], text!));
            const merged = await git(dir, ['merge-file', '-p', '-L', 'the project now', '-L', 'where the agent started', '-L', 'the agent', ...names], 30_000);
            if (!merged.ok && !marks) { return 'conflict'; }
            return { content: Buffer.from(merged.stdout, 'utf8'), mode: fs.statSync(mineFile).mode };
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }

    private write(root: string, file: string, merged: Exclude<Merged, string>): void {
        const target = path.join(root, file);
        if (merged.content === undefined) { fs.rmSync(target, { force: true }); return; }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, merged.content);
        if (merged.mode !== undefined && process.platform !== 'win32') { fs.chmodSync(target, merged.mode & 0o777); }
    }

    /**
     * Bring the agent's changes into the project: all of them, or none when some cannot be merged with what
     * changed there meanwhile. `allowed` throws for a file that must not be written.
     */
    bringIn(allowed: (file: string) => unknown): Promise<{ files: string[]; refused: string[] } | { conflicts: string[] }> { return this.inTurn(() => this.bringInNow(allowed)); }
    private async bringInNow(allowed: (file: string) => unknown): Promise<{ files: string[]; refused: string[] } | { conflicts: string[] }> {
        const ready: { file: string; merged: Exclude<Merged, string> }[] = [];
        const conflicts: string[] = [];
        const files: string[] = [];
        const refused: string[] = [];
        for (const { path: file } of await this.changed()) {
            try { allowed(file); } catch { refused.push(file); continue; }
            const merged = await this.merge(file, this.base, this.project, this.folder);
            if (merged === 'conflict') { conflicts.push(file); continue; }
            files.push(file);
            if (merged !== 'same') { ready.push({ file, merged }); }
        }
        if (conflicts.length) { return { conflicts }; }
        for (const { file, merged } of ready) { this.write(this.project, file, merged); }
        // What comes next is measured from here: the agent may go on.
        await this.startFrom(await this.commit() ?? this.base);
        return { files, refused };
    }

    /**
     * Give the copy what changed in the project since it started, merged with the agent's work. Files where
     * both changed the same lines get conflict marks, for the agent to resolve; they are returned.
     */
    catchUp(): Promise<string[]> { return this.inTurn(() => this.catchUpNow()); }
    private async catchUpNow(): Promise<string[]> {
        const now = await this.checkpoints.now();
        if (!now) { return []; }
        const list = await this.inStore(['diff', '--name-only', '--no-renames', '-z', this.base, now]);
        const marked: string[] = [];
        for (const file of list.stdout.split('\0').filter(Boolean)) {
            const agents = read(path.join(this.folder, file));
            const merged = await this.merge(file, this.base, this.folder, this.project, true);
            if (merged === 'same') { continue; }
            if (merged === 'conflict') { marked.push(file); continue; }
            this.write(this.folder, file, merged);
            if (agents && merged.content && /^<{7} the project now$/m.test(merged.content.toString('utf8'))) { marked.push(file); }
        }
        await this.startFrom(now);
        return marked;
    }

    /** The copy as it is now, as a commit another copy can start from. */
    private async commit(): Promise<string | undefined> {
        await this.stage();
        await this.inCopy(['commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'agent']);
        const head = await this.inCopy(['rev-parse', 'HEAD']);
        return head.ok ? head.stdout.trim() : undefined;
    }

    remove(): Promise<void> { return this.inTurn(() => this.removeNow()); }
    private async removeNow(): Promise<void> {
        // The links go first: git must not follow them into the project's packages.
        const drop = (relative: string, depth: number): void => {
            let entries: fs.Dirent[];
            try { entries = fs.readdirSync(path.join(this.folder, relative), { withFileTypes: true }); } catch { return; }
            for (const entry of entries) {
                const file = path.join(this.folder, relative, entry.name);
                if (LINKED.includes(entry.name) && isLink(file)) { try { fs.unlinkSync(file); } catch { try { fs.rmdirSync(file); } catch { /* in use */ } } }
                else if (entry.isDirectory() && depth < 4) { drop(path.join(relative, entry.name), depth + 1); }
            }
        };
        drop('.', 0);
        await this.inStore(['worktree', 'remove', '--force', this.folder]);
        await fs.promises.rm(this.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
        await this.inStore(['worktree', 'prune']);
        await this.inStore(['update-ref', '-d', this.ref]);
    }
}
