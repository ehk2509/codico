import * as nodeCrypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { compileIgnoreRules, ignoredByRules } from './ignorePattern';
import { git, GitResult } from './backgroundGit';

/**
 * Snapshots of a whole workspace folder, kept in a git repository of Codico's own, outside
 * the project: the project's `.git` (if it has one) is never read or written. A snapshot
 * holds every file the project's own .gitignore does not exclude, whoever changed it:
 * the agent, a terminal command or the user.
 */

/** Folders that are rebuilt, not written: never worth copying, even in a project with no .gitignore. */
const REBUILT = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.git/', '.hg/', '.svn/', '.DS_Store', 'Thumbs.db'];
/**
 * Files that hold credentials. They are never copied into the store, whether or not the
 * project's .gitignore lists them: a checkpoint must not become a second place where a
 * secret lives. The price is that a rewind does not restore them.
 */
export const SENSITIVE = [
    '.env', '.env.*', '!.env.example', '!.env.sample', '!.env.template', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx',
    'id_rsa', 'id_rsa.*', 'id_dsa', 'id_ecdsa', 'id_ecdsa.*', 'id_ed25519', 'id_ed25519.*', '.npmrc', '.pypirc', '.netrc', '.git-credentials', '.htpasswd',
    'credentials.json', 'credentials.yml', 'credentials.yaml', 'secrets.json', 'secrets.yml', 'secrets.yaml', 'service-account*.json', '*.tfstate', '*.tfstate.*', '*.tfvars',
    '.aws/', '.ssh/', '.gnupg/', '.kube/', '.azure/', '.docker/config.json',
];
const ALWAYS_EXCLUDED = [...REBUILT, ...SENSITIVE];
/** Only reuse older stores after checking their contents against current exclusions. */
const RULES_VERSION = 3;
const MARKER = 'CODICO-CHECKPOINTS.txt';
const SNAPSHOT_REFS = 'refs/codico/cp/';

export interface ChangedFile { status: 'modified' | 'added' | 'deleted'; path: string }

/** Where the snapshots of a workspace folder live: one repository per folder. */
export function shadowDir(storageRoot: string, workTree: string): string {
    const key = process.platform === 'win32' ? workTree.toLowerCase() : workTree;
    return path.join(storageRoot, nodeCrypto.createHash('sha256').update(key).digest('hex').slice(0, 16));
}

/**
 * Every command names the snapshot repository and the folder explicitly, and switches off
 * whatever the user's own git configuration would add: hooks, signing, line-ending
 * conversion. A snapshot must be the bytes on disk and must run nothing.
 */
function run(shadow: string, workTree: string, args: string[], timeoutMs = 120_000, input?: string): Promise<GitResult> {
    return git(workTree, [
        `--git-dir=${shadow}`, `--work-tree=${workTree}`,
        '-c', `core.hooksPath=${path.join(shadow, 'no-hooks')}`, '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
        '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-c', 'core.logAllRefUpdates=false', '-c', 'user.name=Codico', '-c', 'user.email=codico@localhost', '-c', 'gc.auto=200', '-c', 'advice.addEmbeddedRepo=false',
        ...args], timeoutMs, input);
}

const sha = (text: string) => /^[0-9a-f]{40,64}$/.exec(text.trim())?.[0];

// Version 2 allowed project negations. Preserve clean history on upgrade. A failed
// scan must stop the upgrade, never trigger deletion of an unverified store.
async function cleanLegacyStore(shadow: string, workTree: string): Promise<boolean> {
    async function list(args: string[]): Promise<string[]> {
        const result = await run(shadow, workTree, args);
        if (!result.ok || result.stdout.includes('\uFFFD')) { throw new Error('Cannot verify legacy checkpoint store'); }
        return result.stdout.split('\0').filter(Boolean);
    }
    if ((await list(['ls-files', '-z'])).some(excluded)) { return false; }
    const trees = await list(['log', '--all', '--format=%T', '-z']);
    for (const tree of new Set(trees)) {
        if ((await list(['ls-tree', '-r', '-z', '--name-only', tree])).some(excluded)) { return false; }
    }
    return true;
}

async function ensureRepository(shadow: string, workTree: string): Promise<boolean> {
    if (fs.existsSync(path.join(shadow, 'HEAD'))) {
        let rules = '';
        try { rules = await fs.promises.readFile(path.join(shadow, MARKER), 'utf8'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
        if (rules.endsWith(`Rules: ${RULES_VERSION}\n`)) { return true; }
        if (rules.endsWith('Rules: 2\n') && await cleanLegacyStore(shadow, workTree)) {
            await fs.promises.writeFile(path.join(shadow, MARKER), rules.replace(/Rules: 2\n$/, 'Rules: ' + RULES_VERSION + '\n'));
            return true;
        }
        await fs.promises.rm(shadow, { recursive: true, force: true });
    }
    // Readable by this user only: it holds a copy of the project's files
    await fs.promises.mkdir(shadow, { recursive: true, mode: 0o700 });
    try { await fs.promises.chmod(shadow, 0o700); } catch { /* a file system without permissions */ }
    const made = await run(shadow, workTree, ['init', '--quiet']);
    if (!made.ok) { return false; }
    await fs.promises.mkdir(path.join(shadow, 'info'), { recursive: true });
    await fs.promises.writeFile(path.join(shadow, 'info', 'exclude'), ALWAYS_EXCLUDED.join('\n') + '\n');
    // So that someone looking at the folder knows what it is and that it can be deleted
    await fs.promises.writeFile(path.join(shadow, MARKER), `Codico checkpoints of ${workTree}\nSafe to delete: only the ability to rewind to earlier messages is lost.\nRules: ${RULES_VERSION}\n`);
    return true;
}

// Project negations can override info/exclude. Filter names before Git hashes any new
// content, including descendants of protected directories and nested Docker configs.
const exclusions = compileIgnoreRules(ALWAYS_EXCLUDED.join('\n'));
function excluded(name: string): boolean {
    const parts = name.split('/');
    return parts.some((_, i) => ignoredByRules(exclusions, parts.slice(0, i + 1).join('/')));
}

/**
 * Records the folder as it is now. Returns the snapshot's id, or undefined when git is missing or failed.
 * `named: false` records it without a name: a state looked at once (to compare with), not one to go back to.
 */
export async function takeSnapshot(storageRoot: string, workTree: string, label: string, named = true): Promise<string | undefined> {
    const shadow = shadowDir(storageRoot, workTree);
    if (!await ensureRepository(shadow, workTree)) { return undefined; }
    // Drop newly ignored files even if they were tracked by an earlier checkpoint.
    const ignored = await run(shadow, workTree, ['ls-files', '-ci', '--exclude-standard', '-z']);
    if (!ignored.ok || ignored.stdout.includes('\uFFFD')) { return undefined; }
    if (ignored.stdout && !(await run(shadow, workTree, ['update-index', '--force-remove', '-z', '--stdin'], 120_000, ignored.stdout)).ok) { return undefined; }
    if (!(await run(shadow, workTree, ['add', '-u'])).ok) { return undefined; }
    const files = await run(shadow, workTree, ['ls-files', '-o', '--exclude-standard', '-z']);
    if (!files.ok || files.stdout.includes('\uFFFD')) { return undefined; }
    const names = files.stdout.split('\0').filter(name => name && !name.endsWith('/') && !excluded(name));
    if (names.length && !(await run(shadow, workTree, ['update-index', '--add', '-z', '--stdin'], 120_000, names.join('\0') + '\0')).ok) { return undefined; }
    // Each snapshot stands alone, under a name that carries its time: old ones can then be dropped without rewriting anything
    const tree = sha((await run(shadow, workTree, ['write-tree'])).stdout);
    if (!tree) { return undefined; }
    const commit = sha((await run(shadow, workTree, ['commit-tree', tree, '-m', label.slice(0, 200) || 'checkpoint'])).stdout);
    if (!commit) { return undefined; }
    if (!named) { return commit; }
    const ref = await run(shadow, workTree, ['update-ref', `${SNAPSHOT_REFS}${Date.now()}-${commit.slice(0, 12)}`, commit]);
    return ref.ok ? commit : undefined;
}

/** Lines added and removed per file between two snapshots (binary files count no lines). */
export interface FileStat { path: string; added: number; removed: number }

export async function statsBetween(storageRoot: string, workTree: string, older: string, newer: string, paths: string[] = []): Promise<FileStat[]> {
    const diff = await run(shadowDir(storageRoot, workTree), workTree, ['diff', '--numstat', '--no-renames', '-z', older, newer, '--', ...paths]);
    if (!diff.ok) { throw new Error('Cannot compare checkpoint trees'); }
    const stats: FileStat[] = [];
    for (const entry of diff.stdout.split('\0').filter(Boolean)) {
        const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
        if (match) { stats.push({ path: match[3], added: Number(match[1]) || 0, removed: Number(match[2]) || 0 }); }
    }
    return stats;
}

/** The unified diff between two snapshots, as plain text (no colour, no pager, no external diff tools). */
export async function diffBetween(storageRoot: string, workTree: string, older: string, newer: string, paths: string[] = []): Promise<string> {
    const diff = await run(shadowDir(storageRoot, workTree), workTree, ['diff', '--no-color', '--no-ext-diff', '--no-renames', older, newer, '--', ...paths]);
    if (!diff.ok) { throw new Error('Cannot compare checkpoint trees'); }
    return diff.stdout;
}

/** A file's content in a snapshot, or undefined when the snapshot does not have it. */
export async function fileInSnapshot(storageRoot: string, workTree: string, snapshot: string, file: string): Promise<Buffer | undefined> {
    if (!sha(snapshot) || file.startsWith('-') || file.includes('\0')) { return undefined; }
    const shown = await run(shadowDir(storageRoot, workTree), workTree, ['show', `${snapshot}:${file}`]);
    return shown.ok ? Buffer.from(shown.stdout, 'utf8') : undefined;
}

/**
 * Deletes the snapshots older than `days` and what only they held. Returns how many went.
 * The state kept for "Undo Last Rewind" is not a dated snapshot and stays.
 */
export async function pruneSnapshots(storageRoot: string, workTree: string, days: number, now = Date.now()): Promise<number> {
    const shadow = shadowDir(storageRoot, workTree);
    if (!(days > 0) || !fs.existsSync(path.join(shadow, 'HEAD'))) { return 0; }
    const refs = (await run(shadow, workTree, ['for-each-ref', '--format=%(refname)', SNAPSHOT_REFS])).stdout.split('\n').filter(Boolean);
    const old = refs.filter(ref => { const taken = Number(/\/(\d+)-[0-9a-f]+$/.exec(ref)?.[1]); return Number.isFinite(taken) && now - taken > days * 86_400_000; });
    for (const ref of old) { await run(shadow, workTree, ['update-ref', '-d', ref]); }
    if (old.length > 0) { await run(shadow, workTree, ['gc', '--prune=now', '--quiet'], 300_000); }
    return old.length;
}

export async function snapshotExists(storageRoot: string, workTree: string, snapshot: string): Promise<boolean> {
    const shadow = shadowDir(storageRoot, workTree);
    if (!sha(snapshot) || !fs.existsSync(path.join(shadow, 'HEAD')) || !await ensureRepository(shadow, workTree)) { return false; }
    return (await run(shadow, workTree, ['cat-file', '-e', `${snapshot}^{commit}`])).ok;
}

/** What differs between two snapshots, as seen from the newer one: what going back would undo. */
export async function changesBetween(storageRoot: string, workTree: string, older: string, newer: string): Promise<ChangedFile[]> {
    const diff = await run(shadowDir(storageRoot, workTree), workTree, ['diff', '--name-status', '--no-renames', '-z', older, newer]);
    if (!diff.ok) { throw new Error('Cannot compare checkpoint trees'); }
    const parts = diff.stdout.split('\0').filter(Boolean);
    const files: ChangedFile[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
        files.push({ status: parts[i] === 'A' ? 'added' : parts[i] === 'D' ? 'deleted' : 'modified', path: parts[i + 1] });
    }
    return files;
}

// Git can replace an ignored directory during a file/directory transition. List
// untracked paths WITHOUT ignore rules, collapsing whole untracked directories.
// A target file must not replace an unrecorded path or any of its descendants.
async function checkUntracked(shadow: string, workTree: string, changes: ChangedFile[], collapse = true): Promise<string | undefined> {
    const other = await run(shadow, workTree, ['ls-files', '--others', ...(collapse ? ['--directory'] : []), '-z']);
    if (!other.ok || other.stdout.includes('\uFFFD')) { return 'Cannot verify excluded files'; }
    const normalize = (name: string) => process.platform === 'linux' ? name : name.normalize('NFC').toLowerCase();
    const writes = new Set(changes.filter(c => c.status !== 'added').map(c => normalize(c.path)));
    const parents = new Set<string>();
    for (const name of writes) {
        for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) { parents.add(name.slice(0, i)); }
    }
    for (const entry of other.stdout.split('\0')) {
        if (!entry) { continue; }
        const name = normalize(entry.replace(/\/$/, ''));
        if (collapse && entry.endsWith('/') && parents.has(name)) {
            return checkUntracked(shadow, workTree, changes, false);
        }
        if (!entry.endsWith('/') && parents.has(name)) { return 'An excluded file blocks restoration: ' + entry; }
        for (let part = name; part; part = part.substring(0, part.lastIndexOf('/'))) {
            if (writes.has(part)) { return 'Rewind would overwrite excluded data: ' + entry; }
        }
    }
    return undefined;
}

export async function restoreSnapshot(storageRoot: string, workTree: string, current: string, target: string, changes: ChangedFile[], dryRun = false): Promise<{ error?: string }> {
    const error = await checkUntracked(shadowDir(storageRoot, workTree), workTree, changes);
    if (error) { return { error }; }
    const result = await run(shadowDir(storageRoot, workTree), workTree,
        ['read-tree', '-m', '-u', ...(dryRun ? ['--dry-run'] : []), current, target]);
    return result.ok ? {} : { error: result.stderr.trim().split('\n')[0] || 'git could not restore the snapshot' };
}

/** Keeps a snapshot from being cleaned up although nothing follows it any more (the state before a rewind). */
export async function keepSnapshot(storageRoot: string, workTree: string, name: string, snapshot: string): Promise<void> {
    const saved = await run(shadowDir(storageRoot, workTree), workTree, ['update-ref', `refs/codico/${name}`, snapshot]);
    if (!saved.ok) { throw new Error('Cannot save undo checkpoint'); }
}

export async function deleteSnapshots(storageRoot: string, workTree: string): Promise<void> {
    await fs.promises.rm(shadowDir(storageRoot, workTree), { recursive: true, force: true });
}
