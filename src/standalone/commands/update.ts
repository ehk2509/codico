/**
 * `codico update`: bring Codico up to date the way it was installed.
 * From npm: installs the latest published version. From a git checkout (npm link): pulls and rebuilds it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CommandContext } from './context';

/** The folder of the running package (where its package.json is), following links. */
export function installRoot(entry = process.argv[1]): string | undefined {
    try {
        let dir = path.dirname(fs.realpathSync(entry));
        for (let depth = 0; depth < 4; depth++) {
            if (fs.existsSync(path.join(dir, 'package.json'))) { return dir; }
            dir = path.dirname(dir);
        }
    } catch { /* unknown */ }
    return undefined;
}

/** npm, started through Node (npm on Windows is a .cmd shim, which cannot be spawned directly). */
function npm(args: string[], cwd: string): ReturnType<typeof spawnSync> {
    const script = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return fs.existsSync(script)
        ? spawnSync(process.execPath, [script, ...args], { cwd, stdio: 'inherit', windowsHide: true })
        : spawnSync('npm', args, { cwd, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' });
}

export async function updateCommand(_args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const root = installRoot();
    if (!root) { throw new Error('Could not tell how Codico was installed'); }
    if (fs.existsSync(path.join(root, '.git'))) {
        out.write(p.gray(`Codico runs from a git checkout (${root}): pulling and rebuilding.`) + '\n');
        const pull = spawnSync('git', ['-C', root, 'pull', '--ff-only'], { stdio: 'inherit', windowsHide: true });
        if (pull.status !== 0) { throw new Error('git pull failed (local changes or a diverged branch?): update the checkout yourself'); }
        if (npm(['run', 'compile'], root).status !== 0) { throw new Error('The rebuild failed: run npm run compile in ' + root); }
        out.write(`${p.green('✓')} Up to date\n`);
        return 0;
    }
    const name = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: string }).name ?? 'codico_cli';
    out.write(p.gray(`Installing the latest ${name} from npm…`) + '\n');
    if (npm(['install', '-g', `${name}@latest`], process.cwd()).status !== 0) { throw new Error(`npm could not install ${name}@latest`); }
    out.write(`${p.green('✓')} Up to date\n`);
    return 0;
}
