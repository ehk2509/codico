/**
 * `codico skill`: skills (reusable instructions the agent can follow, called with /name).
 *   codico skill list
 *   codico skill add <owner/repo | git URL> [--global]   install every folder with a SKILL.md from a repository
 *   codico skill remove <name> [--global]
 * Project skills live in .codico/skills, global ones (every project) in ~/.codico/skills.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { codicoHome, ProjectContext } from '../projectContext';
import { CommandContext, takeOption } from './context';

const SKILL_NAME = /^[\w.-]{1,64}$/;

/** Folders holding a SKILL.md anywhere in a checkout (not inside .git or node_modules), at most 50. */
export function findSkillFolders(root: string): string[] {
    const found: string[] = [];
    const walk = (dir: string, depth: number): void => {
        if (found.length >= 50 || depth > 6) { return; }
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        if (entries.some(e => e.isFile() && e.name === 'SKILL.md')) { found.push(dir); return; }
        for (const entry of entries) {
            if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== '.git' && entry.name !== 'node_modules') { walk(path.join(dir, entry.name), depth + 1); }
        }
    };
    walk(root, 0);
    return found;
}

function copyFolder(from: string, to: string): void {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || entry.name === '.git') { continue; }
        const source = path.join(from, entry.name);
        const target = path.join(to, entry.name);
        if (entry.isDirectory()) { copyFolder(source, target); } else if (entry.isFile()) { fs.copyFileSync(source, target); }
    }
}

export async function skillCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const [global, rest] = takeOption(args, '--global', false);
    const [action = 'list', target] = rest;
    const dir = global ? path.join(codicoHome(), 'skills') : path.join(ctx.cwd, '.codico', 'skills');
    if (action === 'list') {
        const skills = new ProjectContext(ctx.cwd).extensions.skills;
        if (ctx.json) { out.write(JSON.stringify(skills.map(s => ({ name: s.name, description: s.description, path: s.path })), null, 2) + '\n'); return 0; }
        if (!skills.length) { out.write(p.gray('No skills yet. Install some with: codico skill add <owner/repo>') + '\n'); return 0; }
        for (const skill of skills) { out.write(`  ${p.accent('/' + skill.name.padEnd(20))} ${skill.description.slice(0, 80)} ${p.gray(skill.path.startsWith('~') ? '(global)' : '')}\n`); }
        return 0;
    }
    if (action === 'remove') {
        if (!target || !SKILL_NAME.test(target)) { throw new Error('codico skill remove <name> needs a skill name'); }
        const folder = path.join(dir, target);
        if (!fs.existsSync(folder) && !fs.existsSync(folder + '.md')) { throw new Error(`No ${global ? 'global' : 'project'} skill named ${target}`); }
        fs.rmSync(folder, { recursive: true, force: true });
        fs.rmSync(folder + '.md', { force: true });
        out.write(`${p.green('✓')} Removed ${target}\n`);
        return 0;
    }
    if (action === 'add') {
        if (!target) { throw new Error('codico skill add <owner/repo or git URL> needs a source'); }
        const url = /^[\w.-]+\/[\w.-]+$/.test(target) ? `https://github.com/${target}.git` : target;
        if (!/^(https:\/\/|git@|ssh:\/\/)/.test(url)) { throw new Error('Give owner/repo (GitHub) or an https/ssh git URL'); }
        const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-skill-'));
        try {
            out.write(p.gray(`  Downloading ${url}…`) + '\n');
            const clone = spawnSync('git', ['clone', '--depth', '1', '--quiet', url, checkout], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
            if (clone.status !== 0) { throw new Error(`git clone failed: ${(clone.stderr || clone.error?.message || '').trim().split('\n')[0]}`); }
            const folders = findSkillFolders(checkout);
            if (!folders.length) { throw new Error('That repository has no folder with a SKILL.md'); }
            const installed: string[] = [];
            for (const folder of folders) {
                const name = folder === checkout ? path.basename(target).replace(/\.git$/, '') : path.basename(folder);
                if (!SKILL_NAME.test(name)) { continue; }
                fs.rmSync(path.join(dir, name), { recursive: true, force: true });
                copyFolder(folder, path.join(dir, name));
                installed.push(name);
            }
            out.write(`${p.green('✓')} Installed ${installed.length} skill${installed.length === 1 ? '' : 's'} ${global ? 'for every project' : 'in this project'}: ${installed.map(n => '/' + n).join(', ')}\n`);
            out.write(p.gray('  Skills are instructions the agent reads; look through them before relying on them.') + '\n');
        } finally {
            fs.rmSync(checkout, { recursive: true, force: true });
        }
        return 0;
    }
    throw new Error(`Unknown skill action "${action}" (list, add, remove)`);
}
