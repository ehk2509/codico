/**
 * Checkpoints for the CLI: before each request that may change files, the folder is recorded in a git
 * repository of Codico's own under ~/.codico/checkpoints (the project's .git is never read or written).
 * /undo puts the files back as they were before the last request (again: the one before), /redo takes
 * the undo back, /rewind goes back to before any request. Snapshots older than a week are dropped.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import {
    ChangedFile, FileStat, changesBetween, diffBetween, fileInSnapshot, keepSnapshot, pruneSnapshots, restoreSnapshot,
    statsBetween, takeSnapshot,
} from '../checkpointGit';

export interface Checkpoint { id: string; label: string; at: number }

export type UndoResult = { restored: ChangedFile[]; label: string } | { error: string };

/** What changed since a checkpoint: the files, and the lines added and removed in all of them. */
export interface ChangeStats { files: FileStat[]; added: number; removed: number }

const MAX_CHECKPOINTS = 50;

export class Checkpoints {
    private readonly stack: Checkpoint[] = [];
    /** The state an undo left, so /redo can return to it. */
    private undone: Checkpoint | undefined;

    constructor(readonly cwd: string, private readonly root = path.join(path.dirname(process.env.CODICO_CONFIG || path.join(os.homedir(), '.codico', 'config.json')), 'checkpoints')) { }

    get list(): readonly Checkpoint[] { return this.stack; }
    get canRedo(): boolean { return !!this.undone; }

    /** Drop snapshots older than a week (best effort, at startup). */
    async prune(days = 7): Promise<void> {
        try { await pruneSnapshots(this.root, this.cwd, days); } catch { /* cleanup only */ }
    }

    /**
     * Record the folder before a request. Returns the id of the checkpoint that holds the folder as it is
     * now (a new one, or the last one when nothing changed since), or undefined when git is missing or failed.
     */
    async snapshot(label: string): Promise<string | undefined> {
        const id = await takeSnapshot(this.root, this.cwd, label);
        if (!id) { return undefined; }
        // Only a change since the last checkpoint is worth a new one.
        const last = this.stack[this.stack.length - 1];
        if (last && (last.id === id || !(await changesBetween(this.root, this.cwd, last.id, id)).length)) { return last.id; }
        this.stack.push({ id, label, at: Date.now() });
        if (this.stack.length > MAX_CHECKPOINTS) { this.stack.shift(); }
        return id;
    }

    /** The folder as it is now, recorded without a name (to compare with, not to go back to). */
    now(): Promise<string | undefined> { return takeSnapshot(this.root, this.cwd, 'now', false); }

    /** The files that differ now from a checkpoint (default: the latest). */
    async changesSince(index = this.stack.length - 1): Promise<ChangedFile[] | undefined> {
        const target = this.stack[index];
        return target ? this.changesSinceId(target.id) : undefined;
    }

    /** The files that differ now from the checkpoint with this id. */
    async changesSinceId(id: string): Promise<ChangedFile[] | undefined> {
        const current = await this.now();
        return current ? changesBetween(this.root, this.cwd, id, current) : undefined;
    }

    /**
     * Lines added and removed since the checkpoint with this id, per file and in all. `current`: a state
     * from now() to compare with (several comparisons, one recording).
     */
    async statsSince(id: string, paths: string[] = [], now?: string): Promise<ChangeStats | undefined> {
        try {
            const current = now ?? await this.now();
            if (!current) { return undefined; }
            const files = await statsBetween(this.root, this.cwd, id, current, paths);
            return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
        } catch { return undefined; }
    }

    /** The unified diff from the checkpoint with this id to the folder as it is now (or to `now`, from now()). */
    async diffSince(id: string, paths: string[] = [], now?: string): Promise<string | undefined> {
        try {
            const current = now ?? await this.now();
            return current ? await diffBetween(this.root, this.cwd, id, current, paths) : undefined;
        } catch { return undefined; }
    }

    /** A file as it was at the checkpoint with this id (undefined: it did not exist then). */
    fileAt(id: string, file: string): Promise<Buffer | undefined> { return fileInSnapshot(this.root, this.cwd, id, file); }

    /** Put the files back as they were at a checkpoint (default: before the last request) and drop it and later ones. */
    async undo(index = this.stack.length - 1): Promise<UndoResult> {
        const target = this.stack[index];
        if (!target) { return { error: 'There is no checkpoint to go back to yet.' }; }
        return this.restore(target.id, target.label);
    }

    /**
     * Put the files back as they were at the checkpoint with this id; it and the checkpoints after it are
     * dropped from the /undo list. /redo returns to the state before.
     */
    async restore(id: string, label: string): Promise<UndoResult> {
        const current = await takeSnapshot(this.root, this.cwd, `before undo of: ${label}`);
        if (!current) { return { error: 'Could not record the current state (is git installed?).' }; }
        const changes = await changesBetween(this.root, this.cwd, id, current);
        if (changes.length) {
            const restored = await restoreSnapshot(this.root, this.cwd, current, id, changes);
            if (restored.error) { return { error: restored.error }; }
            await keepSnapshot(this.root, this.cwd, 'cli-redo', current).catch(() => undefined);
            this.undone = { id: current, label, at: Date.now() };
        }
        const index = this.stack.findIndex(c => c.id === id);
        if (index >= 0) { this.stack.splice(index); }
        return { restored: changes, label };
    }

    /** Take the last undo back. */
    async redo(): Promise<UndoResult> {
        const back = this.undone;
        if (!back) { return { error: 'There is nothing to redo.' }; }
        const current = await takeSnapshot(this.root, this.cwd, 'before redo');
        if (!current) { return { error: 'Could not record the current state (is git installed?).' }; }
        const changes = await changesBetween(this.root, this.cwd, current, back.id);
        if (changes.length) {
            const restored = await restoreSnapshot(this.root, this.cwd, current, back.id, changes);
            if (restored.error) { return { error: restored.error }; }
        }
        this.undone = undefined;
        this.stack.push({ id: current, label: back.label, at: Date.now() });
        return { restored: changes, label: back.label };
    }
}
