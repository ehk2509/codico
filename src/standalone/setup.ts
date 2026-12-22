/**
 * Getting a model to use, step by step in the terminal: an API key pasted here, a free local model, an
 * existing Claude Code or Codex login, or another server. Shown on a first run when nothing here can run a
 * model yet, and from the model list ("Add an API key…").
 */
import type { Paint } from './tui/ansi';
import { SYMBOLS } from './tui/ansi';
import type { Choice, SelectOptions } from './tui/select';
import { PROVIDER_KEYS, saveKey } from './commands/auth';
import { localCommand } from './commands/local';
import type { CommandContext } from './commands/context';
import { ADD_KEY, CUSTOM_MODEL, OTHER_SERVER, isModel, modelChoices, ollamaModels, providerModels } from './models';
import { Hardware, describeHardware, detectHardware, recommendModels } from './hardware';

/** What the steps need from the terminal. */
export interface SetupUi {
    p: Paint;
    say(text: string): void;
    pick<T>(options: SelectOptions<T>): Promise<T | undefined>;
    ask(label: string): Promise<string | undefined>;
    secret(label: string): Promise<string | undefined>;
    /** For downloading a model with its progress. */
    context(ollamaUrl: string): CommandContext;
    /** What this computer has (tests give their own). */
    hardware?(): Promise<Hardware>;
}

/** The model chosen, and the local server it is on when that is another one now. */
export interface SetupResult { model: string; ollamaUrl?: string; keyAdded?: boolean }

interface KeyProvider { id: string; name: string; page: string }
const KEY_PROVIDERS: KeyProvider[] = [
    { id: 'anthropic', name: 'Anthropic (Claude)', page: 'https://platform.claude.com/settings/keys' },
    { id: 'openai', name: 'OpenAI (GPT)', page: 'https://platform.openai.com/api-keys' },
    { id: 'google', name: 'Google (Gemini)', page: 'https://aistudio.google.com/apikey' },
    { id: 'openrouter', name: 'OpenRouter (many models, some free)', page: 'https://openrouter.ai/keys' },
    { id: 'deepseek', name: 'DeepSeek', page: 'https://platform.deepseek.com/api_keys' },
    { id: 'groq', name: 'Groq', page: 'https://console.groq.com/keys' },
    { id: 'mistral', name: 'Mistral', page: 'https://console.mistral.ai/api-keys' },
    { id: 'xai', name: 'xAI (Grok)', page: 'https://console.x.ai' },
    { id: 'cerebras', name: 'Cerebras', page: 'https://cloud.cerebras.ai' },
];

async function typeId(ui: SetupUi): Promise<string | undefined> {
    ui.say(ui.p.gray('  For example ollama/llama3.2, direct:openai/gpt-6-sol, or an OpenRouter ID such as qwen/qwen3.8-27b'));
    return (await ui.ask(ui.p.gray('  Model ID: ')))?.trim() || undefined;
}

async function pickModel(ui: SetupUi, title: string, choices: Choice<string>[]): Promise<string | undefined> {
    const chosen = await ui.pick({ title, choices: [...choices, { value: CUSTOM_MODEL, label: 'Type a model ID…' }], filter: true, maxVisible: 12 });
    return chosen === CUSTOM_MODEL ? typeId(ui) : chosen;
}

async function withKey(ui: SetupUi): Promise<SetupResult | undefined> {
    const { p } = ui;
    const provider = await ui.pick<KeyProvider>({ title: 'Which provider is the key from?', filter: true, maxVisible: 12,
        choices: KEY_PROVIDERS.map(value => ({ value, label: value.name, hint: process.env[PROVIDER_KEYS[value.id]] ? 'has a key: replaces it' : value.page.replace('https://', '') })) });
    if (!provider) { return undefined; }
    ui.say(p.gray(`  Get a key at ${provider.page}`));
    const key = await ui.secret(`  Paste the key ${p.gray('(it is not shown)')}: `);
    if (!key) { ui.say(p.gray('  No key saved.')); return undefined; }
    if (/\s/.test(key)) { ui.say(p.yellow('  That has spaces in it, so it is not a key. Nothing was saved.')); return undefined; }
    saveKey(provider.id, key);
    ui.say(`${p.green(SYMBOLS.check)} Saved, readable only by you ${p.gray('· codico auth remove ' + provider.id + ' deletes it')}`);
    const model = await pickModel(ui, `Which ${provider.name.replace(/ \(.*/, '')} model?`, providerModels(provider.id));
    return model ? { model, keyAdded: true } : undefined;
}

async function withOllama(ui: SetupUi, url: string): Promise<SetupResult | undefined> {
    const { p } = ui;
    const [found, hardware] = await Promise.all([ollamaModels(url), (ui.hardware ?? (() => detectHardware()))()]);
    // The models that run on this computer, the one to start with first.
    const fitting = recommendModels(hardware).filter(item => item.fit !== 'no').sort((a, b) => Number(b.best) - Number(a.best));
    const best = fitting[0];
    if (found instanceof Error) {
        ui.say(`  1. Install Ollama from ${p.accent('https://ollama.com/download')} and start it.\n  2. Choose this again: Codico then downloads a model that suits this computer${best ? ` (${best.model.name}, ${best.model.size} GB)` : ''}.\n`);
        ui.say(p.gray(`  This computer: ${describeHardware(hardware)}\n`));
        return undefined;
    }
    if (found.length) {
        const model = await pickModel(ui, 'Which local model?', found.map(name => ({ value: 'ollama/' + name, label: name, hint: 'runs on this computer' })));
        return model ? { model } : undefined;
    }
    ui.say(p.gray(`  This computer: ${describeHardware(hardware)}`));
    if (!fitting.length) {
        ui.say(p.yellow('  No local model for code fits in this computer\'s memory: an API key, or your Claude Code or Codex login, works better here.'));
        return undefined;
    }
    const chosen = await ui.pick<string>({
        title: 'Ollama has no model yet. Which one should Codico download?', filter: true, maxVisible: 8,
        choices: [...fitting.slice(0, 5).map(item => ({ value: item.model.name, label: `${item.best ? '★ ' : ''}${item.model.name}`,
            hint: `${item.model.size} GB · ${item.fit === 'gpu' ? 'on the graphics card, fast' : item.model.moe ? 'on the processor, quick enough' : 'on the processor, slower'} · ${item.model.note}` })),
        { value: CUSTOM_MODEL, label: 'Another model…', hint: 'any name from ollama.com/library' }],
        footer: '★ suits this computer best · enter downloads it · esc goes back',
    });
    const name = chosen === CUSTOM_MODEL ? (await ui.ask(p.gray('  Its name in Ollama (for example llama3.2): ')))?.trim() : chosen;
    if (!name) { return undefined; }
    try { await localCommand(['pull', name], ui.context(url)); }
    catch (error) { ui.say(p.red(`  ${(error as Error).message}`)); return undefined; }
    return { model: 'ollama/' + name };
}

async function withServer(ui: SetupUi): Promise<SetupResult | undefined> {
    const { p } = ui;
    ui.say(p.gray('  For example http://localhost:1234 (LM Studio) or http://localhost:8080 (llama.cpp)'));
    const typed = (await ui.ask(p.gray('  Address: ')))?.trim();
    if (!typed) { return undefined; }
    const url = (/^https?:\/\//i.test(typed) ? typed : 'http://' + typed).replace(/\/+(?:v1\/?)?$/, '');
    if (!URL.canParse(url)) { ui.say(p.yellow(`  "${typed}" is not an address.`)); return undefined; }
    const found = await ollamaModels(url);
    if (found instanceof Error) { ui.say(p.yellow(`  No model server answered at ${url} (${found.message}). Is it running?`)); return undefined; }
    if (!found.length) { ui.say(p.yellow(`  The server at ${url} has no model loaded yet.`)); return undefined; }
    const model = await pickModel(ui, 'Which model on this server?', found.map(name => ({ value: 'ollama/' + name, label: name, hint: url })));
    return model ? { model, ollamaUrl: url } : undefined;
}

/** Follow an entry of the model list that is not a model. */
export function followChoice(ui: SetupUi, chosen: string): Promise<SetupResult | undefined> {
    if (chosen === ADD_KEY) { return withKey(ui); }
    if (chosen === OTHER_SERVER) { return withServer(ui); }
    return typeId(ui).then(model => model ? { model } : undefined);
}

/**
 * Ways to get a model, until one is chosen or the person leaves (esc): on a first run, when nothing here can
 * run one yet (`first`), and with codico setup.
 */
export async function setUpModel(ui: SetupUi, ollamaUrl: string, first = true): Promise<SetupResult | undefined> {
    const { p } = ui;
    ui.say(first ? `  ${p.bold('No model is set up on this computer yet.')} Codico works with any of these:\n` : `  ${p.bold('Set up the model Codico uses.')} Any of these works:\n`);
    for (;;) {
        const way = await ui.pick<'key' | 'ollama' | 'login' | 'server' | 'id'>({ title: 'How do you want to run Codico?', choices: [
            { value: 'key', label: 'With an API key', hint: 'Anthropic, OpenAI, Google, OpenRouter… · paste it here' },
            { value: 'ollama', label: 'With a free model on this computer', hint: 'Ollama · nothing is sent to a cloud model' },
            { value: 'login', label: 'With my Claude Code or Codex login', hint: 'no API key needed' },
            { value: 'server', label: 'With another local server', hint: 'LM Studio, llama.cpp, vLLM' },
            { value: 'id', label: 'Type a model ID', hint: 'if you know the one you want' },
        ], footer: '↑↓ to move · enter to choose · esc to do it later (/model)' });
        if (!way) { return undefined; }
        let result: SetupResult | undefined;
        if (way === 'key') { result = await withKey(ui); }
        else if (way === 'ollama') { result = await withOllama(ui, ollamaUrl); }
        else if (way === 'server') { result = await withServer(ui); }
        else if (way === 'id') { result = await followChoice(ui, CUSTOM_MODEL); }
        else {
            // Installed since the start of this list?
            const logins = (await modelChoices('', ollamaUrl)).filter(c => /^(?:claude-code|chatgpt)\//.test(c.value) && isModel(c.value));
            if (logins.length) {
                const model = await pickModel(ui, 'Which model?', logins);
                result = model ? { model } : undefined;
            } else {
                ui.say('  Neither "claude" nor "codex" is installed. Install one and sign in,\n  then choose this again:\n'
                    + `    npm install -g @anthropic-ai/claude-code   ${p.gray('then run: claude')}\n    npm install -g @openai/codex               ${p.gray('then run: codex')}\n`);
            }
        }
        if (result) { return result; }
    }
}
