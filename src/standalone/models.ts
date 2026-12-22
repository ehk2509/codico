/** Model discovery, pre-flight checks and plain-language errors for the standalone CLI. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DIRECT_PROVIDERS, parseDirectModelId } from '../directProviderClient';
import { CLAUDE_CODE_MODELS } from '../claudeCodeClient';
import { KEY_FOR_PROVIDER } from './agent';
import { locate } from './cliProviders';
import type { Choice } from './tui/select';
import { SYMBOLS } from './tui/ansi';

/** Entries of the model list that are not models: they lead to one. */
export const CUSTOM_MODEL = '\u0000custom';
export const ADD_KEY = '\u0000key';
export const OTHER_SERVER = '\u0000server';
export const isModel = (value: string): boolean => !value.startsWith('\u0000');

/** The model list the editor's menu shows too (media/models.json), bundled with the CLI. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const CATALOG = require('../../media/models.json') as { tier: string; provider: string; models: { id: string; label: string }[] }[];

const catalog = (tier: string): { id: string; label: string; provider: string }[] =>
    CATALOG.filter(group => group.tier === tier).flatMap(group => group.models.map(model => ({ ...model, provider: group.provider })));

/** What Ollama says about its models: size, precision, room on the disk. */
const localFacts = new Map<string, string>();

/**
 * Models served at the local endpoint: Ollama's /api/tags, or the OpenAI-compatible /v1/models that
 * llama.cpp, LM Studio, vLLM and similar servers expose.
 */
export async function ollamaModels(url: string): Promise<string[] | Error> {
    const base = url.replace(/\/+$/, '');
    let failure: Error = new Error('no answer');
    try {
        const response = await fetch(base + '/api/tags', { signal: AbortSignal.timeout(2500) });
        if (response.ok) {
            const body = await response.json() as { models?: { name: string; size?: number; details?: { parameter_size?: string; quantization_level?: string } }[] };
            if (Array.isArray(body.models)) {
                for (const m of body.models) {
                    const facts = [m.details?.parameter_size, m.details?.quantization_level, m.size ? `${(m.size / 1e9).toFixed(1)} GB` : undefined].filter(Boolean);
                    if (facts.length) { localFacts.set(m.name, facts.join(' · ')); }
                }
                return body.models.map(m => m.name);
            }
        }
        failure = new Error(`HTTP ${response.status}`);
    } catch (error) { failure = error as Error; }
    try {
        const response = await fetch(base + '/v1/models', { signal: AbortSignal.timeout(2500) });
        if (!response.ok) { return new Error(`HTTP ${response.status}`); }
        const body = await response.json() as { data?: { id: string }[] };
        if (Array.isArray(body.data)) { return body.data.map(m => m.id); }
    } catch { /* report the first failure */ }
    return failure;
}

function cliFound(model: 'claude-code' | 'chatgpt'): boolean {
    const cli = model === 'claude-code'
        ? locate('claude', 'CODICO_CLAUDE_PATH', '@anthropic-ai/claude-code', 'cli.js')
        : locate('codex', 'CODICO_CODEX_PATH', '@openai/codex', 'bin/codex.js');
    return path.isAbsolute(cli.command) && fs.existsSync(cli.command);
}

/** The models of one provider's key: its own API, or everything OpenRouter offers of the bundled list. */
export function providerModels(provider: string): Choice<string>[] {
    if (provider === 'openrouter') {
        return [...catalog('premium').map(m => ({ value: m.id, label: m.label, hint: `${m.provider} · OpenRouter` })),
            ...catalog('free').map(m => ({ value: m.id, label: m.label, hint: `${m.provider} · OpenRouter · free` }))];
    }
    const id = provider === 'xai' ? 'grok' : provider;
    const found = DIRECT_PROVIDERS.find(p => p.id === id);
    return (found?.models ?? []).map(m => ({ value: `direct:${found!.id}/${m.id}`, label: m.displayName, hint: `${found!.name} · your API key` }));
}

/** Favourites first with their star, then the models used lately, then the others as they were. */
export function arrangeModels(choices: Choice<string>[], favorites: string[], recent: string[]): Choice<string>[] {
    const models = choices.filter(c => isModel(c.value));
    const place = (choice: Choice<string>): number => {
        const favorite = favorites.indexOf(choice.value);
        const used = recent.indexOf(choice.value);
        return favorite >= 0 ? favorite : choice.current ? 1000 : used >= 0 ? 1001 + used : 5000;
    };
    return [...models.map((choice, at) => ({ choice: { ...choice, mark: favorites.includes(choice.value) ? SYMBOLS.star : undefined, tag: !favorites.includes(choice.value) && recent.includes(choice.value) ? 'recent' : undefined }, at }))
        .sort((a, b) => place(a.choice) - place(b.choice) || a.at - b.at).map(item => item.choice),
        ...choices.filter(c => !isModel(c.value))];
}

/**
 * Everything this machine can use right now: pulled Ollama models, logged-in CLIs, providers with keys.
 * The entries after them lead to more: an API key, another server, an ID to type.
 */
export async function modelChoices(current: string, ollamaUrl: string): Promise<Choice<string>[]> {
    const choices: Choice<string>[] = [];
    const add = (choice: Choice<string>): void => {
        if (!choices.some(c => c.value === choice.value)) { choices.push({ ...choice, current: choice.value === current }); }
    };
    const local = await ollamaModels(ollamaUrl);
    if (Array.isArray(local)) {
        for (const name of local) { add({ value: 'ollama/' + name, label: name, hint: ['on this computer', localFacts.get(name)].filter(Boolean).join(' · ') }); }
    }
    if (cliFound('claude-code')) {
        for (const name of CLAUDE_CODE_MODELS) { add({ value: 'claude-code/' + name, label: `Claude ${name[0].toUpperCase() + name.slice(1)}`, hint: 'your Claude Code login' }); }
    }
    if (cliFound('chatgpt')) { for (const m of catalog('chatgpt')) { add({ value: m.id, label: m.label, hint: 'your ChatGPT login' }); } }
    for (const provider of DIRECT_PROVIDERS) {
        const key = KEY_FOR_PROVIDER[provider.id];
        if (key && process.env[key]) { providerModels(provider.id).forEach(add); }
    }
    if (process.env.OPENROUTER_API_KEY) { providerModels('openrouter').forEach(add); }
    // A model typed by its ID is not in any list; one that cannot run here is not offered as if it could.
    if (current && !choices.some(c => c.value === current) && !await modelProblem(current, ollamaUrl)) {
        choices.unshift({ value: current, label: current, hint: 'current', current: true });
    }
    return [...choices,
        { value: ADD_KEY, label: 'Add an API key…', hint: 'Anthropic, OpenAI, Google, OpenRouter and others' },
        { value: OTHER_SERVER, label: 'Use another local server…', hint: 'LM Studio, llama.cpp, vLLM' },
        { value: CUSTOM_MODEL, label: 'Type a model ID…', hint: 'direct:provider/model, ollama/name, or an OpenRouter ID' }];
}

/** Whether a model can be tried at once, without asking anything over the network: its key is there, or its program. */
export function couldRun(model: string): boolean {
    if (model.startsWith('ollama/')) { return true; }
    if (model.startsWith('claude-code/')) { return cliFound('claude-code'); }
    if (model.startsWith('chatgpt/')) { return cliFound('chatgpt'); }
    const direct = parseDirectModelId(model);
    if (direct) { return !!process.env[KEY_FOR_PROVIDER[direct.providerId] ?? '']; }
    return !model.startsWith('direct:') && !!process.env.OPENROUTER_API_KEY;
}

/** Why the model cannot be used right now, in plain words, or undefined if it looks usable. */
export async function modelProblem(model: string, ollamaUrl: string): Promise<string | undefined> {
    if (model.startsWith('ollama/')) {
        const found = await ollamaModels(ollamaUrl);
        if (found instanceof Error) { return `No local model server is answering at ${ollamaUrl} (is Ollama or your model server running?).`; }
        const name = model.slice(7);
        if (!found.some(m => m === name || m === name + ':latest')) { return `The model "${name}" isn't available on the local server at ${ollamaUrl}.`; }
        return undefined;
    }
    if (model.startsWith('claude-code/')) { return cliFound('claude-code') ? undefined : 'Claude Code (the "claude" command) isn\'t installed.'; }
    if (model.startsWith('chatgpt/')) { return cliFound('chatgpt') ? undefined : 'The Codex CLI (the "codex" command) isn\'t installed.'; }
    const direct = parseDirectModelId(model);
    if (model.startsWith('direct:') && !direct) { return `"${model}" isn't a valid model ID (expected direct:provider/model).`; }
    const key = direct ? KEY_FOR_PROVIDER[direct.providerId] : 'OPENROUTER_API_KEY';
    if (!key) { return `Codico doesn't know the provider "${direct?.providerId}".`; }
    if (!process.env[key]) { return `${key} isn't set, so ${direct ? DIRECT_PROVIDERS.find(p => p.id === direct.providerId)?.name ?? direct.providerId : 'OpenRouter'} can't be used.`; }
    return undefined;
}

/** Providers' ways of saying that the model takes text only. */
export const IMAGE_REFUSED = /(?:not|n't|cannot|no endpoints found that) support (?:image|vision|multimodal)|image[\w\s'"`.()]{0,60}(?:not (?:be )?support|unsupported|not available|is disabled)|unknown variant `?image_url|missing data required for image input/i;

/**
 * Why a model failed in a way another model would not: unreachable, overloaded, rate-limited, out of credit,
 * refused the key or does not exist. undefined: a failure of the request itself, which another model would share.
 */
export function failoverReason(message: string): string | undefined {
    const raw = message.replace(/\s+/g, ' ');
    if (/\b429\b|rate.?limit|too many requests/i.test(raw)) { return 'rate-limited'; }
    if (/insufficient.{0,20}(credit|balance|funds)|\b402\b|quota/i.test(raw)) { return 'out of credit'; }
    if (/overloaded|\b(?:500|502|503|504|529)\b|bad gateway|service unavailable|internal server error|server error/i.test(raw)) { return 'not answering properly'; }
    if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|socket hang up|network|timed? ?out/i.test(raw)) { return 'unreachable'; }
    if (/\b40[13]\b|invalid.{0,20}(api )?key|unauthori[sz]ed|authentication|_API_KEY is required|forbidden/i.test(raw)) { return 'not allowed in with its key'; }
    if (/model ['"]?[^'"]*['"]? not found|not_found_error|model not found|no such model|unknown model|does not exist|\b404\b/i.test(raw)) { return 'not there'; }
    return undefined;
}

/** Turn a raw provider/agent error into a short explanation and a next step. */
export function friendlyError(message: string, model: string, ollamaUrl: string): { title: string; hint?: string; modelIssue?: boolean; stepLimit?: boolean; budgetLimit?: boolean } {
    const raw = message.replace(/\s+/g, ' ').trim();
    const name = model.replace(/^ollama\//, '');
    if (/invalid direct model|unsupported provider/i.test(raw)) {
        return { title: `"${model}" isn't a model Codico can use.`, hint: 'Choose another with /model', modelIssue: true };
    }
    if (/model ['"]?[^'"]*['"]? not found|not_found_error|model not found/i.test(raw) && model.startsWith('ollama/')) {
        return { title: `The model "${name}" isn't installed in Ollama.`, hint: `Choose another with /model, or install it: ollama pull ${name}`, modelIssue: true };
    }
    if (/ECONNREFUSED|fetch failed|connect ETIMEDOUT|socket hang up/i.test(raw) && model.startsWith('ollama/')) {
        return { title: `Can't reach Ollama at ${ollamaUrl}.`, hint: 'Start Ollama (open the app or run: ollama serve), or choose another model with /model', modelIssue: true };
    }
    const key = /([A-Z_]+_API_KEY) is required/.exec(raw);
    if (key) { return { title: `${key[1]} isn't set.`, hint: 'Add it with /model (Add an API key), set it in your environment, or choose another model', modelIssue: true }; }
    if (/\b401\b|invalid.{0,20}(api )?key|unauthori[sz]ed|authentication/i.test(raw)) {
        return { title: 'The provider rejected the API key.', hint: 'Enter it again with /model (Add an API key), or choose another model', modelIssue: true };
    }
    if (IMAGE_REFUSED.test(raw)) {
        return { title: 'This model cannot see images.', hint: 'Choose one that can with /model, or send the message without the image', modelIssue: true };
    }
    if (/\b429\b|rate.?limit|quota|too many requests/i.test(raw)) {
        return { title: 'The provider is rate-limiting requests.', hint: 'Wait a moment and try again, or choose another model with /model' };
    }
    if (/insufficient.{0,20}(credit|balance|funds)|\b402\b/i.test(raw)) {
        return { title: 'The provider account is out of credit.', hint: 'Top it up, or choose another model with /model', modelIssue: true };
    }
    const budget = /^Stopped: this request has (used [\d.]+k? tokens|cost \$[\d.]+), its budget is (\S+)\./.exec(raw);
    if (budget) { return { title: `Codico stopped: this request has ${budget[1]}, its budget is ${budget[2]}; the task may not be finished.`, hint: 'Say "continue" to go on, or change the budget: /settings', budgetLimit: true }; }
    const steps = /Stopped after (\d+) model requests/.exec(raw);
    if (steps) { return { title: `Codico stopped after ${steps[1]} steps; the task may not be finished.`, hint: 'Say "continue" to keep going, or allow more steps: codico config set maxSteps 100', stepLimit: true }; }
    if (/ended prematurely \((length|max_tokens)\)/.test(raw)) {
        return { title: 'The reply was cut off: the model hit its output limit.', hint: 'Say "continue", or ask for a smaller step' };
    }
    if (/context.{0,20}(length|window)|too many tokens|maximum context/i.test(raw)) {
        return { title: 'The conversation is too long for this model.', hint: 'Run /compact to summarise it, or /new to start fresh' };
    }
    return { title: raw.length > 300 ? raw.slice(0, 300) + '…' : raw };
}
