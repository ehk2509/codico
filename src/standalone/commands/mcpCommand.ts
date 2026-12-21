/**
 * `codico mcp`: the MCP servers of this project (.mcp.json).
 *   codico mcp list
 *   codico mcp add <name> -- <command> [args…] [--env KEY=VALUE]…     a local server (stdio)
 *   codico mcp add <name> <https://url> [--header "Name: value"]…      a remote server (streamable HTTP)
 *   codico mcp remove <name>
 *   codico mcp login <name> / logout <name>                             sign in to a remote server (OAuth)
 * Servers still start only with --allow-mcp (or from /mcp in the chat), and each start and tool call asks first.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CommandContext } from './context';
import { forgetToken, openInBrowser, probeChallenge, signIn, storedToken } from '../mcpAuth';

type ServerEntry = { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> };

function configPath(cwd: string): string {
    const existing = ['.mcp.json', 'mcp.json'].map(f => path.join(cwd, f)).find(f => fs.existsSync(f));
    return existing ?? path.join(cwd, '.mcp.json');
}

function readConfig(file: string): { mcpServers: Record<string, ServerEntry> } {
    if (!fs.existsSync(file)) { return { mcpServers: {} }; }
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, ServerEntry> };
    return { ...parsed, mcpServers: parsed.mcpServers ?? {} };
}

function writeConfig(file: string, config: { mcpServers: Record<string, ServerEntry> }): void {
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n');
    fs.renameSync(temp, file);
}

/** Split `name: value` / `KEY=VALUE` options out of an argument list. */
function pairs(args: string[], flag: string, separator: RegExp): [Record<string, string>, string[]] {
    const found: Record<string, string> = {};
    const rest: string[] = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] !== flag) { rest.push(args[i]); continue; }
        const raw = args[++i];
        const at = raw?.search(separator) ?? -1;
        if (!raw || at <= 0) { throw new Error(`${flag} needs a value like ${flag === '--env' ? 'KEY=VALUE' : '"Name: value"'}`); }
        found[raw.slice(0, at).trim()] = raw.slice(at + 1).trim();
    }
    return [found, rest];
}

export async function mcpCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const file = configPath(ctx.cwd);
    const [action = 'list', name, ...rest] = args;
    if (action === 'list') {
        const servers = Object.entries(readConfig(file).mcpServers);
        if (ctx.json) { out.write(JSON.stringify(Object.fromEntries(servers), null, 2) + '\n'); return 0; }
        if (!servers.length) { out.write(p.gray(`No MCP servers in ${path.basename(file)}. Add one with: codico mcp add <name> -- <command>`) + '\n'); return 0; }
        for (const [serverName, entry] of servers) {
            const signedIn = entry.url && storedToken(entry.url) ? p.green(' · signed in') : '';
            out.write(`${p.bold(serverName.padEnd(16))} ${entry.url ? p.cyan(entry.url) + p.gray(' (http)') + signedIn : [entry.command, ...(entry.args ?? [])].join(' ')}\n`);
        }
        out.write(p.gray(`\n${file} · servers start with --allow-mcp, or from /mcp in the chat`) + '\n');
        return 0;
    }
    if (!name || !/^[\w.-]{1,64}$/.test(name)) { throw new Error(`codico mcp ${action} needs a server name (letters, digits, . _ -)`); }
    const config = readConfig(file);
    if (action === 'login' || action === 'logout') {
        const url = config.mcpServers[name]?.url;
        if (!url) { throw new Error(`${name} is not a remote (http) MCP server in ${path.basename(file)}`); }
        if (action === 'logout') {
            out.write(forgetToken(url) ? `${p.green('✓')} Signed out of ${name}\n` : p.gray(`Not signed in to ${name}.`) + '\n');
            return 0;
        }
        const challenge = await probeChallenge(url);
        if (challenge === undefined) { out.write(p.gray(`${name} answered without asking for a sign-in: nothing to do.`) + '\n'); return 0; }
        await signIn(url, challenge, {
            open: openInBrowser,
            onUrl: link => out.write(`Opening the sign-in page in your browser. If it does not open, visit:\n  ${link}\n`),
        });
        out.write(`${p.green('✓')} Signed in to ${name}\n`);
        return 0;
    }
    if (action === 'remove') {
        if (!config.mcpServers[name]) { throw new Error(`No MCP server named ${name} in ${path.basename(file)}`); }
        delete config.mcpServers[name];
        writeConfig(file, config);
        out.write(`${p.green('✓')} Removed ${name}\n`);
        return 0;
    }
    if (action === 'add') {
        let entry: ServerEntry;
        const dash = rest.indexOf('--');
        if (dash >= 0) {
            const [env, before] = pairs(rest.slice(0, dash), '--env', /=/);
            if (before.length) { throw new Error('Put options before --, and the command after it'); }
            const [command, ...commandArgs] = rest.slice(dash + 1);
            if (!command) { throw new Error('codico mcp add <name> -- <command> needs a command after --'); }
            entry = { command, args: commandArgs, ...(Object.keys(env).length ? { env } : {}) };
        } else {
            const [headers, remaining] = pairs(rest, '--header', /:/);
            const url = remaining[0];
            if (!url || !/^https?:\/\//i.test(url)) { throw new Error('Give a command after -- for a local server, or an http(s) URL for a remote one'); }
            entry = { url, ...(Object.keys(headers).length ? { headers } : {}) };
        }
        const replaced = !!config.mcpServers[name];
        config.mcpServers[name] = entry;
        writeConfig(file, config);
        out.write(`${p.green('✓')} ${replaced ? 'Updated' : 'Added'} ${name} in ${path.basename(file)}. Start Codico with --allow-mcp to use it.\n`);
        return 0;
    }
    throw new Error(`Unknown mcp action "${action}" (list, add, remove, login, logout)`);
}
