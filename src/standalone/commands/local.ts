/**
 * `codico local`: models running on this computer.
 *   codico local [list]          the models the local server has (Ollama, or any OpenAI-compatible server)
 *   codico local recommend       what this computer has, and the models that fit it
 *   codico local bench [model]   how fast a model reads and writes here, and whether it calls tools
 *   codico local pull <model>    download a model into Ollama, with progress
 *   codico local rm <model>      delete a model from Ollama
 *   codico local use <model>     make it the default model (ollama/<model>)
 */
import { loadUserConfig, setUserConfig } from '../config';
import { CommandContext } from './context';
import { Hardware, describeHardware, detectHardware, memoryFor, recommendModels } from '../hardware';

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
    if (action === 'recommend') { return recommend(ctx, await detectHardware()); }
    if (action === 'bench') { return bench(ctx, model); }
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
    throw new Error(`Unknown local action "${action}" (list, recommend, bench, pull, rm, use)`);
}

/** The models Ollama has here, or none (it is not running, or it is another server). */
async function installed(base: string): Promise<string[]> {
    try { return (((await getJson(base + '/api/tags')) as { models?: OllamaModel[] }).models ?? []).map(m => m.name); } catch { return []; }
}

/** codico local recommend: the computer, and the models that run on it, the one to start with marked. */
export async function recommend(ctx: CommandContext, hardware: Hardware): Promise<number> {
    const { p, out } = ctx;
    const base = ctx.ollamaUrl.replace(/\/+$/, '');
    const list = recommendModels(hardware);
    const have = new Set(await installed(base));
    if (ctx.json) {
        out.write(JSON.stringify({ hardware, models: list.map(item => ({ name: item.model.name, size: item.model.size, fit: item.fit, recommended: item.best, installed: have.has(item.model.name) })) }, null, 2) + '\n');
        return 0;
    }
    out.write(`${p.bold('This computer:')} ${describeHardware(hardware)}\n\n`);
    const runs = list.filter(item => item.fit !== 'no');
    if (!runs.length) { out.write(p.yellow('  No local model for code fits in this computer\'s memory: use a model through an API key (codico setup).') + '\n'); }
    const width = Math.max(...runs.map(item => item.model.name.length));
    for (const item of runs) {
        const where = item.fit === 'gpu' ? p.green('on the graphics card · fast') : item.model.moe ? p.yellow('on the processor · quick enough') : p.yellow('on the processor · slower');
        out.write(`  ${item.best ? p.accent('★') : ' '} ${item.model.name.padEnd(width)}  ${p.gray(`${String(item.model.size).padStart(4)} GB`)}  ${where}  ${p.gray(item.model.note)}${have.has(item.model.name) ? p.green('  installed') : ''}\n`);
    }
    const large = list.filter(item => item.fit === 'no');
    if (large.length) { out.write(p.gray(`\n  Too large for this computer: ${large.map(item => `${item.model.name} (needs ${Math.ceil(memoryFor(item.model) / 1024 ** 3)} GB)`).join(', ')}`) + '\n'); }
    const best = list.find(item => item.best);
    if (best) {
        out.write(p.gray(`\n${have.has(best.model.name) ? 'Use the one marked ★' : 'Download the one marked ★'}: ${have.has(best.model.name) ? `codico local use ${best.model.name}` : `codico local pull ${best.model.name}`} · measure it here: codico local bench ${best.model.name}`) + '\n');
    }
    return 0;
}

/** A task to measure with: some code to read, and an answer to write. */
const BENCH_PROMPT = `Here is a TypeScript function:

function parseDuration(text: string): number {
    const match = /^(\\d+)(ms|s|m|h)$/.exec(text.trim());
    if (!match) { throw new Error('bad duration: ' + text); }
    const value = Number(match[1]);
    switch (match[2]) {
        case 'ms': return value;
        case 's': return value * 1000;
        case 'm': return value * 60_000;
        default: return value * 3_600_000;
    }
}

Write unit tests for it with node:test, covering every unit and the error.`;

export interface BenchResult {
    model: string;
    server: 'ollama' | 'openai';
    loadSeconds?: number;
    /** Ollama: the part of the model on the graphics card, 0 to 1. */
    onGraphics?: number;
    promptPerSecond?: number;
    outputPerSecond?: number;
    firstTokenSeconds?: number;
    tools?: boolean;
}

/** How fast a model reads and writes on the local server, and whether it calls tools. */
export async function measure(base: string, model: string, timeoutMs = 300_000): Promise<BenchResult> {
    const post = async (url: string, body: unknown): Promise<Response> => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const ollama = await getJson(base + '/api/tags').then(() => true, () => false);
    if (ollama) {
        const started = Date.now();
        // An empty prompt loads the model and answers nothing.
        const loaded = await post(base + '/api/generate', { model, prompt: '', keep_alive: '5m' });
        if (!loaded.ok) { throw new Error(`Ollama could not load ${model}: HTTP ${loaded.status} ${(await loaded.text()).slice(0, 200)}`); }
        await loaded.text();
        const loadSeconds = (Date.now() - started) / 1000;
        const running = (((await getJson(base + '/api/ps').catch(() => ({}))) as { models?: { name: string; size?: number; size_vram?: number }[] }).models ?? []).find(m => m.name === model || m.name === model + ':latest');
        const response = await post(base + '/api/generate', { model, prompt: BENCH_PROMPT, stream: false, think: false, options: { num_predict: 160, temperature: 0 } });
        if (!response.ok) { throw new Error(`${model} did not answer: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`); }
        const stats = await response.json() as { eval_count?: number; eval_duration?: number; prompt_eval_count?: number; prompt_eval_duration?: number };
        const rate = (count?: number, nanos?: number): number | undefined => count && nanos ? count / (nanos / 1e9) : undefined;
        const chat = await post(base + '/api/chat', {
            model, stream: false, think: false, options: { num_predict: 120, temperature: 0 },
            messages: [{ role: 'user', content: 'Read the file package.json.' }],
            tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file of the project', parameters: { type: 'object', properties: { filepath: { type: 'string' } }, required: ['filepath'] } } }],
        });
        const answer = chat.ok ? await chat.json() as { message?: { tool_calls?: unknown[] } } : undefined;
        return {
            model, server: 'ollama', loadSeconds,
            onGraphics: running?.size ? Math.min(1, (running.size_vram ?? 0) / running.size) : undefined,
            promptPerSecond: rate(stats.prompt_eval_count, stats.prompt_eval_duration),
            outputPerSecond: rate(stats.eval_count, stats.eval_duration),
            tools: !!answer?.message?.tool_calls?.length,
        };
    }
    // Another server (LM Studio, llama.cpp, vLLM): the time to the first word, and the words after it.
    const started = Date.now();
    const response = await post(base + '/v1/chat/completions', { model, stream: true, max_tokens: 160, temperature: 0, stream_options: { include_usage: true }, messages: [{ role: 'user', content: BENCH_PROMPT }] });
    if (!response.ok || !response.body) { throw new Error(`${model} did not answer at ${base}: HTTP ${response.status}`); }
    let first: number | undefined;
    let pieces = 0;
    let counted: number | undefined;
    let pending = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).trim();
            pending = pending.slice(newline + 1);
            if (!line.startsWith('data:') || line.includes('[DONE]')) { continue; }
            try {
                const event = JSON.parse(line.slice(5)) as { choices?: { delta?: { content?: string; reasoning_content?: string } }[]; usage?: { completion_tokens?: number } };
                if (event.choices?.[0]?.delta?.content || event.choices?.[0]?.delta?.reasoning_content) { first ??= Date.now(); pieces++; }
                if (event.usage?.completion_tokens) { counted = event.usage.completion_tokens; }
            } catch { /* not an event */ }
        }
    }
    const ended = Date.now();
    const tokens = counted ?? pieces;
    return {
        model, server: 'openai',
        firstTokenSeconds: first ? (first - started) / 1000 : undefined,
        outputPerSecond: first && ended > first && tokens > 1 ? (tokens - 1) / ((ended - first) / 1000) : undefined,
    };
}

/** What a speed means for working with the agent. */
export function verdict(outputPerSecond: number | undefined): { text: string; good: boolean | undefined } {
    if (outputPerSecond === undefined) { return { text: 'not measured', good: undefined }; }
    if (outputPerSecond >= 20) { return { text: 'fast enough to work with', good: true }; }
    if (outputPerSecond >= 8) { return { text: 'usable: answers take a while', good: undefined }; }
    return { text: 'slow: a smaller model suits this computer better (codico local recommend)', good: false };
}

async function bench(ctx: CommandContext, named: string | undefined): Promise<number> {
    const { p, out } = ctx;
    const base = ctx.ollamaUrl.replace(/\/+$/, '');
    const configured = loadUserConfig().config.model;
    const model = named?.replace(/^ollama\//, '') ?? (configured?.startsWith('ollama/') ? configured.slice(7) : undefined) ?? (await installed(base))[0];
    if (!model) { throw new Error('codico local bench needs a model: name one, or download one first (codico local recommend)'); }
    if (!ctx.json) { out.write(p.gray(`Measuring ${model} at ${base} (the first run loads it, which can take a minute)…`) + '\n'); }
    const result = await measure(base, model);
    if (ctx.json) { out.write(JSON.stringify({ ...result, verdict: verdict(result.outputPerSecond).text }, null, 2) + '\n'); return 0; }
    const rate = (value?: number): string => value === undefined ? p.gray('not measured') : `${value >= 100 ? Math.round(value) : value.toFixed(1)} tokens/s`;
    const rows: [string, string][] = [];
    if (result.loadSeconds !== undefined) { rows.push(['loading', `${result.loadSeconds.toFixed(1)} s${result.onGraphics !== undefined ? p.gray(` · ${Math.round(result.onGraphics * 100)}% on the graphics card`) : ''}`]); }
    if (result.firstTokenSeconds !== undefined) { rows.push(['first word', `${result.firstTokenSeconds.toFixed(1)} s`]); }
    if (result.server === 'ollama') { rows.push(['reading', rate(result.promptPerSecond)]); }
    rows.push(['writing', rate(result.outputPerSecond)]);
    if (result.tools !== undefined) { rows.push(['tool calls', result.tools ? p.green('✓ native') : p.yellow('written in its answers (Codico reads them, less reliably)')]); }
    const said = verdict(result.outputPerSecond);
    rows.push(['verdict', said.good === true ? p.green(said.text) : said.good === false ? p.yellow(said.text) : said.text]);
    for (const [name, value] of rows) { out.write(`  ${p.gray(name.padEnd(11))} ${value}\n`); }
    return 0;
}
