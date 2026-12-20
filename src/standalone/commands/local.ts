/**
 * `codico local`: models running on this computer.
 *   codico local [list]          the models the local server has (Ollama, or any OpenAI-compatible server)
 *   codico local pull <model>    download a model into Ollama, with progress
 *   codico local rm <model>      delete a model from Ollama
 *   codico local use <model>     make it the default model (ollama/<model>)
 */
import { setUserConfig } from '../config';
import { CommandContext } from './context';

interface OllamaModel { name: string; size?: number; modified_at?: string }

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
    const response = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(5000) });
    if (!response.ok) { throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`); }
    return response.json();
}

const gigabytes = (bytes?: number): string => bytes ? `${(bytes / 1e9).toFixed(1)} GB` : '';

export async function localCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const base = ctx.ollamaUrl.replace(/\/+$/, '');
    const [action = 'list', model] = args;
    if (action === 'list') {
        let models: OllamaModel[] | undefined;
        let loaded = new Set<string>();
        try {
            models = ((await getJson(base + '/api/tags')) as { models?: OllamaModel[] }).models;
            loaded = new Set((((await getJson(base + '/api/ps').catch(() => ({}))) as { models?: OllamaModel[] }).models ?? []).map(m => m.name));
        } catch { /* not Ollama: try the OpenAI-compatible listing */ }
        if (!models) {
            try {
                const listed = (await getJson(base + '/v1/models')) as { data?: { id: string }[] };
                models = (listed.data ?? []).map(m => ({ name: m.id }));
            } catch (error) {
                throw new Error(`No local model server answered at ${base} (${(error as Error).message}). Start Ollama, or set its address: codico config set ollamaUrl <url>`);
            }
        }
        if (ctx.json) { out.write(JSON.stringify(models, null, 2) + '\n'); return 0; }
        if (!models.length) { out.write(p.gray(`No models yet. Download one with: codico local pull qwen2.5-coder:7b`) + '\n'); return 0; }
        for (const m of models) {
            out.write(`  ${loaded.has(m.name) ? p.green('●') : p.gray('○')} ${m.name.padEnd(34)} ${p.gray(gigabytes(m.size).padStart(8))}${loaded.has(m.name) ? p.gray('  loaded') : ''}\n`);
        }
        out.write(p.gray(`\n${base} · use one with: codico --model ollama/<name>, or make it the default: codico local use <name>`) + '\n');
        return 0;
    }
    if (!model) { throw new Error(`codico local ${action} needs a model name, e.g. qwen2.5-coder:7b`); }
    if (action === 'use') {
        const id = model.startsWith('ollama/') ? model : 'ollama/' + model;
        setUserConfig('model', id);
        out.write(`${p.green('✓')} Default model: ${id}\n`);
        return 0;
    }
    if (action === 'rm' || action === 'remove') {
        const response = await fetch(base + '/api/delete', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: model }), signal: AbortSignal.timeout(30_000) });
        if (!response.ok) { throw new Error(`Could not delete ${model}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`); }
        out.write(`${p.green('✓')} Deleted ${model}\n`);
        return 0;
    }
    if (action === 'pull') {
        const response = await fetch(base + '/api/pull', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: model, stream: true }) });
        if (!response.ok || !response.body) { throw new Error(`Could not download ${model}: HTTP ${response.status} (is this an Ollama server?)`); }
        const decoder = new TextDecoder();
        let pending = '';
        let last = '';
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            pending += decoder.decode(chunk, { stream: true });
            let newline: number;
            while ((newline = pending.indexOf('\n')) >= 0) {
                const line = pending.slice(0, newline).trim();
                pending = pending.slice(newline + 1);
                if (!line) { continue; }
                const event = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
                if (event.error) { throw new Error(event.error); }
                const percent = event.total ? Math.floor(100 * (event.completed ?? 0) / event.total) : undefined;
                const text = percent !== undefined
                    ? `${event.status} ${'█'.repeat(Math.floor(percent / 4)).padEnd(25, '░')} ${percent}% ${p.gray(`${gigabytes(event.completed)} / ${gigabytes(event.total)}`)}`
                    : event.status ?? '';
                if (out.isTTY) { out.write('\r\x1b[2K  ' + text); }
                else if (text !== last && percent === undefined) { out.write('  ' + text + '\n'); }
                last = text;
            }
        }
        out.write(`${out.isTTY ? '\n' : ''}${p.green('✓')} ${model} is ready. Use it with: codico --model ollama/${model}\n`);
        return 0;
    }
    throw new Error(`Unknown local action "${action}" (list, pull, rm, use)`);
}
