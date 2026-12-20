/**
 * Checkpoints for the CLI: before each request that may change files, the folder is recorded in a git
 * repository of Codico's own under ~/.codico/checkpoints (the project's .git is never read or written).
 * /undo puts the files back as they were before the last request (again: the one before), /redo takes
 * the undo back. Snapshots older than a week are dropped.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { ChangedFile, changesBetween, keepSnapshot, pruneSnapshots, restoreSnapshot, takeSnapshot } from '../checkpointGit';

export interface Checkpoint { id: string; label: string; at: number }

export type UndoResult = { restored: ChangedFile[]; label: string } | { error: string };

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

    /** Record the folder before a request; false when git is missing or the snapshot failed. */
    async snapshot(label: string): Promise<boolean> {
        const id = await takeSnapshot(this.root, this.cwd, label);
        if (!id) { return false; }
        // Only a change since the last checkpoint is worth a new one.
        const last = this.stack[this.stack.length - 1];
        if (last && last.id !== id && !(await changesBetween(this.root, this.cwd, last.id, id)).length) { return true; }
        this.stack.push({ id, label, at: Date.now() });
        if (this.stack.length > MAX_CHECKPOINTS) { this.stack.shift(); }
        return true;
    }

    /** The files that differ now from a checkpoint (default: the latest). */
    async changesSince(index = this.stack.length - 1): Promise<ChangedFile[] | undefined> {
        const target = this.stack[index];
        if (!target) { return undefined; }
        const current = await takeSnapshot(this.root, this.cwd, 'now');
        return current ? changesBetween(this.root, this.cwd, target.id, current) : undefined;
    }

    /** Put the files back as they were at a checkpoint (default: before the last request) and drop it and later ones. */
    async undo(index = this.stack.length - 1): Promise<UndoResult> {
        const target = this.stack[index];
        if (!target) { return { error: 'There is no checkpoint to go back to yet.' }; }
        const current = await takeSnapshot(this.root, this.cwd, `before undo of: ${target.label}`);
        if (!current) { return { error: 'Could not record the current state (is git installed?).' }; }
        const changes = await changesBetween(this.root, this.cwd, target.id, current);
        if (changes.length) {
            const restored = await restoreSnapshot(this.root, this.cwd, current, target.id, changes);
            if (restored.error) { return { error: restored.error }; }
            await keepSnapshot(this.root, this.cwd, 'cli-redo', current).catch(() => undefined);
            this.undone = { id: current, label: target.label, at: Date.now() };
        }
        this.stack.splice(index);
        return { restored: changes, label: target.label };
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
