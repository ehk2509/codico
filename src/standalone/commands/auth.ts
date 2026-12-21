/**
 * `codico auth`: API keys saved once, instead of environment variables.
 *   codico auth                          choose a provider and type its key (hidden)
 *   codico auth set <provider> <key>     save a key (provider: anthropic, openai, openrouter, deepseek…)
 *   codico auth list                     which providers have a key, and where it comes from
 *   codico auth remove <provider>
 * Keys are kept in ~/.codico/credentials.json, readable only by you. A key in the environment wins.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { KEY_FOR_PROVIDER } from '../agent';
import { codicoHome } from '../projectContext';
import { CommandContext } from './context';

/** Provider names users type, and the environment variable each key goes in. */
export const PROVIDER_KEYS: Record<string, string> = { ...KEY_FOR_PROVIDER, xai: 'XAI_API_KEY', openrouter: 'OPENROUTER_API_KEY' };

export function credentialsFile(): string { return path.join(codicoHome(), 'credentials.json'); }

export function loadCredentials(): Record<string, string> {
    try {
        const file = credentialsFile();
        if (fs.lstatSync(file).isSymbolicLink()) { return {}; }
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
        return Object.fromEntries(Object.entries(parsed).filter(([k, v]) => /^[A-Z][A-Z0-9_]*_API_KEY$/.test(k) && typeof v === 'string' && v)) as Record<string, string>;
    } catch { return {}; }
}

/** Put saved keys into the environment where none is set, so every provider finds them. */
export function applyCredentials(env: NodeJS.ProcessEnv = process.env): string[] {
    const applied: string[] = [];
    for (const [name, key] of Object.entries(loadCredentials())) {
        if (!env[name]) { env[name] = key; applied.push(name); }
    }
    return applied;
}

function saveCredentials(credentials: Record<string, string>): void {
    const file = credentialsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(credentials, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
    if (process.platform !== 'win32') { fs.chmodSync(file, 0o600); }
}

function envName(provider: string): string {
    const name = PROVIDER_KEYS[provider.toLowerCase()] ?? (/^[A-Z][A-Z0-9_]*_API_KEY$/.test(provider) ? provider : undefined);
    if (!name) { throw new Error(`Unknown provider "${provider}". Providers: ${Object.keys(PROVIDER_KEYS).join(', ')}`); }
    return name;
}

/** Save one provider's key, and use it from now on. Returns the file it is in. */
export function saveKey(provider: string, key: string): string {
    const variable = envName(provider);
    saveCredentials({ ...loadCredentials(), [variable]: key.trim() });
    process.env[variable] = key.trim();
    return credentialsFile();
}

const masked = (key: string): string => key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : '…';

/** Read a line from the terminal without showing it. */
function readHidden(prompt: string, out: NodeJS.WriteStream): Promise<string> {
    return new Promise((resolve, reject) => {
        const input = process.stdin;
        out.write(prompt);
        let value = '';
        input.setRawMode?.(true);
        input.resume();
        input.setEncoding('utf8');
        const done = (error?: Error): void => {
            input.off('data', onData);
            input.setRawMode?.(false);
            input.pause();
            out.write('\n');
            if (error) { reject(error); } else { resolve(value); }
        };
        const onData = (chunk: string): void => {
            for (const char of chunk) {
                if (char === '\r' || char === '\n') { done(); return; }
                if (char === '\u0003') { done(new Error('Cancelled')); return; }
                if (char === '\u007f' || char === '\b') { if (value) { value = value.slice(0, -1); out.write('\b \b'); } continue; }
                if (char >= ' ') { value += char; out.write('*'); }
            }
        };
        input.on('data', onData);
    });
}

export async function authCommand(args: string[], ctx: CommandContext, choose?: (providers: string[]) => Promise<string | undefined>): Promise<number> {
    const { p, out } = ctx;
    const [action = ctx.interactive ? 'login' : 'list', provider, key] = args;
    const credentials = loadCredentials();
    if (action === 'list') {
        const rows = Object.entries(PROVIDER_KEYS).filter(([name], i, all) => all.findIndex(([, v]) => v === PROVIDER_KEYS[name]) === i);
        for (const [name, variable] of rows) {
            const source = process.env[variable] && process.env[variable] !== credentials[variable] ? 'environment' : credentials[variable] ? 'saved' : '';
            const value = process.env[variable] ?? credentials[variable];
            out.write(`  ${source ? p.green('✓') : p.gray('·')} ${name.padEnd(11)} ${p.gray(variable.padEnd(20))} ${source ? `${masked(value!)} ${p.gray(`(${source})`)}` : p.gray('not set')}\n`);
        }
        out.write(p.gray(`\nSaved keys: ${credentialsFile()}`) + '\n');
        return 0;
    }
    if (action === 'remove') {
        const variable = envName(provider ?? '');
        if (!credentials[variable]) { out.write(p.gray(`No saved key for ${provider}.`) + '\n'); return 0; }
        delete credentials[variable];
        saveCredentials(credentials);
        out.write(`${p.green('✓')} Removed the saved key for ${provider}\n`);
        return 0;
    }
    if (action === 'set') {
        const variable = envName(provider ?? '');
        if (!key) { throw new Error('codico auth set <provider> <key> needs the key'); }
        credentials[variable] = key.trim();
        saveCredentials(credentials);
        out.write(`${p.green('✓')} Saved the ${provider} key (${masked(key.trim())}) to ${credentialsFile()}\n`);
        return 0;
    }
    if (action === 'login') {
        if (!ctx.interactive) { throw new Error('codico auth needs a terminal; use codico auth set <provider> <key>'); }
        const providers = Object.keys(PROVIDER_KEYS).filter(name => name !== 'grok');
        const chosen = choose ? await choose(providers) : providers[0];
        if (!chosen) { return 0; }
        const typed = (await readHidden(`  ${PROVIDER_KEYS[chosen]} for ${chosen}: `, out)).trim();
        if (!typed) { out.write(p.gray('  Nothing saved.') + '\n'); return 0; }
        credentials[PROVIDER_KEYS[chosen]] = typed;
        saveCredentials(credentials);
        out.write(`${p.green('✓')} Saved. Use a ${chosen} model with: codico --model ${chosen === 'openrouter' ? '<vendor>/<model>' : `direct:${chosen === 'xai' ? 'grok' : chosen}/<model>`}\n`);
        return 0;
    }
    throw new Error(`Unknown auth action "${action}" (list, set, remove, or no action to choose interactively)`);
}
