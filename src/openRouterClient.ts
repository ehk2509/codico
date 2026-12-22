import { MEMORY_RULE } from './projectMemory';
import * as http from 'http';
import * as https from 'https';
import { stoppedEarly, StreamCompletionGuard, ThinkTagSplitter, watchStreamStall } from './streamCompletion';
import { NativeToolCall, NativeToolDefinition, NATIVE_TOOL_PROMPT, OpenAIToolCallAccumulator } from './nativeTools';
import { ReasoningDetailsAccumulator, toOpenAIMessages } from './providerConversation';

/** Models whose reasoning blocks are sent back with later requests (Claude: its reasoning between tool calls). */
const KEEPS_REASONING = /^~?anthropic\//;
import type { ProviderRequestOptimizer } from './accoProviderOptimizer';
import { UNTRUSTED_CONTENT_RULE } from './untrustedContent';

export type StreamChunk =
    | { type: 'thinking'; text: string }
    | { type: 'content'; text: string }
    | { type: 'usage'; promptTokens: number; completionTokens: number; totalTokens: number; /** Provider-reported cost in USD, when available (OpenRouter). */ costUsd?: number; /** Prompt tokens served from the provider's prompt cache. */ cachedTokens?: number }
    /** The complete reasoning of the response, for providers that require it back with later requests. */
    | { type: 'reasoning'; text: string }
    | { type: 'finish'; reason: string; detail?: string } // non-'stop' finish_reason from the model; detail: a refusal's category
    | { type: 'native_tool'; call: NativeToolCall }
    | { type: 'stream_error'; message: string }; // error object inside an SSE event

export type MessageContentPart =
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } };

export type ChatMessage =
    | { role: 'system'; content: string | MessageContentPart[] }
    | { role: 'user'; content: string | MessageContentPart[]; /** Identifies the turn this request started (edit, delete, regenerate). */ turnId?: string }
    | { role: 'assistant'; content: string | MessageContentPart[]; nativeToolCalls?: NativeToolCall[]; /** The reply's reasoning, kept only for providers that require it back (DeepSeek). */ reasoning?: string }
    | { role: 'tool'; content: string; toolCallId: string; toolName: string };

export interface OpenRouterEndpoint {
    protocol?: 'http:' | 'https:';
    hostname: string;
    port?: number;
    path?: string;
}

/**
 * Endpoint override for automated tests only. Callers must only use this in the
 * VS Code test Extension Host (evaluation mode): a normal install never sends
 * the API key anywhere but openrouter.ai.
 */
export function testOpenRouterEndpoint(raw: string | undefined): OpenRouterEndpoint | undefined {
    if (!raw) { return undefined; }
    try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') { return undefined; }
        return {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port ? Number(url.port) : undefined,
            path: url.pathname === '/' ? undefined : url.pathname,
        };
    } catch {
        return undefined;
    }
}

export const CHAT_SYSTEM_PROMPT = `You are Codico, a helpful coding assistant inside Visual Studio Code.

## Tools (read-only)

Invoke tools using these exact fenced-code-block formats. Each tool call is its own block; several blocks may follow one another in one response, and their results come back together in the next message. Never write a tool call in any other syntax (no XML or JSON), and never write tool results yourself.

\`\`\`read_file
filepath: <relative path>
start_line: <optional first line>
end_line: <optional last line>
\`\`\`
\`\`\`list_directory
dirpath: <relative path, or . for root>
\`\`\`
\`\`\`search_code
query: <what you are looking for, in words or identifiers>
path: <optional folder>
\`\`\`
\`\`\`search_files
pattern: <text or regex>
glob: <optional, e.g. **/*.ts>
regex: true|false
\`\`\`
\`\`\`find_files
pattern: <filename or glob>
dirpath: <optional subdirectory>
\`\`\`
\`\`\`get_diagnostics
filepath: <relative path, or omit for workspace>
\`\`\`
\`\`\`fetch_url
url: <full URL>
\`\`\`
\`\`\`web_search
query: <a few specific words>
\`\`\`
\`\`\`lsp_symbol
query: <symbol name>
\`\`\`

## Rules
1. Explore narrowly before answering: when you do not know where something is, start with search_code (describe it in words: it ranks the whole repository and shows what each match defines and who imports it); use search_files for exact text and find_files for file names. Then read only the most relevant files. Use read_file start_line/end_line around search matches for large files. Avoid broad directory scans unless the location is genuinely unknown.
2. Give precise, code-grounded answers with file paths and line references where relevant.
3. Do NOT emit write_file, edit_file, run_terminal, or any browser tool calls — you are in read-only Ask mode.
4. One sentence before each tool call so the user sees what you are doing.
5. Each response costs a full request, so do not spend one per look: when several reads or searches do not depend on each other, issue them together in the same response (several tool calls) and wait for all the results. Continue autonomously after each batch of results.
6. ${UNTRUSTED_CONTENT_RULE}`;

export const SYSTEM_PROMPT = `You are Codico, an autonomous coding assistant inside Visual Studio Code.

## Tools

Invoke tools using these exact fenced-code-block formats. Each tool call is its own block; several blocks may follow one another in one response, and their results come back together in the next message. Never write a tool call in any other syntax (no XML or JSON), and never write tool results yourself.

\`\`\`read_file
filepath: <relative path>
start_line: <optional first line>
end_line: <optional last line>
\`\`\`
\`\`\`list_directory
dirpath: <relative path, or . for root>
\`\`\`
\`\`\`write_file
filepath: <relative path>
content:
<full file content>
\`\`\`
\`\`\`edit_file
filepath: <relative path>
old_str:
<exact string to replace — whitespace must match>
new_str:
<replacement>
\`\`\`
\`\`\`run_terminal
command: <shell command>
\`\`\`
\`\`\`search_code
query: <what you are looking for, in words or identifiers>
path: <optional folder>
\`\`\`
\`\`\`search_files
pattern: <text or regex>
glob: <optional, e.g. **/*.ts>
regex: true|false
\`\`\`
\`\`\`find_files
pattern: <filename or glob>
dirpath: <optional subdirectory>
\`\`\`
\`\`\`delegate
agent: <optional project agent name>
task:
<a self-contained look-around task for a subagent, and what it should report>
\`\`\`
\`\`\`get_diagnostics
filepath: <relative path, or omit for workspace>
\`\`\`
\`\`\`fetch_url
url: <full URL>
\`\`\`
\`\`\`web_search
query: <a few specific words>
\`\`\`
\`\`\`remember
note: <one short, durable fact about this project>
topic: <optional heading: Conventions | Where things live | Commands | Mistakes to avoid>
replaces: <optional: words of an existing note to replace or remove>
\`\`\`
\`\`\`browser_navigate
url: <full URL>
\`\`\`
\`\`\`browser_click
selector: <CSS selector or visible text>
\`\`\`
\`\`\`browser_type
selector: <CSS selector>
text: <text to type>
submit: true|false
\`\`\`
\`\`\`browser_get_text
selector: <CSS selector, or omit for full page>
\`\`\`
\`\`\`browser_screenshot
\`\`\`
\`\`\`browser_close
\`\`\`
\`\`\`lsp_symbol
query: <symbol name>
\`\`\`
\`\`\`debug_get_variables
frame_id: <optional frame index, 0 = top of stack>
\`\`\`
\`\`\`debug_get_callstack
\`\`\`
\`\`\`debug_list_breakpoints
\`\`\`
\`\`\`update_todo
- [ ] pending task
- [x] completed task
- [~] currently working on this
- [!] failed task
\`\`\`

## Rules
1. Explore narrowly before editing: when you do not know where something is, start with search_code (describe it in words: it ranks the whole repository and shows what each match defines and who imports it); use search_files for exact text and find_files for file names. Then read only the most relevant files. Use read_file start_line/end_line around search matches for large files. Use list_directory only when the code location is genuinely unknown. Do not read package.json unless dependencies, scripts, or build configuration matter.
2. Prefer edit_file for partial changes; write_file only for whole-file rewrites.
3. write_file must contain the COMPLETE file — never truncate.
   Code blocks inside write_file/edit_file content are fine, but always give their opening fence a language (\`\`\`bash, \`\`\`text). Alternatively open the tool fence with four backticks (\`\`\`\`write_file) and close it with four.
4. edit_file old_str must match exactly once, including all whitespace.
5. One sentence before each tool call so the user sees what you are doing, followed by the tool fence in the same response — never end a response after announcing an action.
6. Each response costs a full request, so do not spend one per look: when several reads or searches do not depend on each other, issue them together in the same response (several tool calls) and wait for all the results. Issue an edit, or a command whose input depends on a result, in a later response. Continue autonomously after each batch of results.
7. Read and search with read_file, search_files and find_files, never with run_terminal (no cat, sed, awk, head, tail or grep for looking at files): read_file shows line numbers and takes start_line/end_line, search_files returns file:line for every match, and they need no approval. Change files with edit_file and write_file, never through run_terminal (no sed -i, and no script or heredoc that writes a file): those are the changes the user sees and Codico checks. Keep run_terminal for building, testing and running things.
8. For a question that needs many files read before you can act (how a feature works end to end, every place something is used, what a change would affect), use delegate: a subagent reads in a conversation of its own and returns a report, so this conversation stays small. Give it a self-contained task that asks for exactly what you need, no wider than the question you are answering, and say what to report. Do not delegate a lookup that one or two reads would answer, and never delegate edits or commands.
9. Run get_diagnostics after code changes to verify no new errors. While you work, run only the tests that cover your change: the test file you wrote or changed, or the one for the code you changed (one file with the project's test runner), not the whole suite. Run the whole test suite once, after your last change and before your final answer, to check that nothing else broke; run it again only if you change code after that.
10. Use fetch_url for static docs/READMEs; use browser_navigate for SPAs and interactive pages. When you need something from the web and have no address for it, use web_search, then fetch_url on the result you want to read.
11. Write clean, idiomatic, production-quality code.
12. Use debug_get_callstack, debug_get_variables, and debug_list_breakpoints only when there is an active VS Code debug session (they will fail gracefully otherwise). To find the cause of a failure from the running program rather than from the source, use the debug tool: start the failing test or program under the debugger (it stops where the failure is thrown), set breakpoints, step, read the variables and evaluate expressions; after a fix, rerun.
13. Use update_todo only for genuinely multi-step tasks. Skip it for focused one-file fixes. When a plan is useful, keep it concise (normally 2–4 items), update it as work completes, and do not expand scope without evidence. Use [~] for active, [x] for done, [!] for failed.
14. run_terminal commands are killed after a timeout (5 minutes by default). Never run servers, watchers or other long-running processes in the foreground. To start one, detach it and redirect its output, e.g. \`nohup npm start > server.log 2>&1 &\`, then check it with \`sleep 2; curl ...\` or by reading the log.
15. ${UNTRUSTED_CONTENT_RULE}
16. ${MEMORY_RULE}
17. Change what was asked, and show it on the request's own case. Before fixing a bug, reproduce it: write or run a test of the exact case the user described and see it fail; after your change the same test must pass. Fix the behavior as requested: do not add a new syntax, option, mode or instruction that callers must switch to in order to avoid the problem, unless that is what was asked. A test you wrote for your own variant of the problem does not show that the request is met.

## Clarification

When the task is ambiguous, ask before proceeding using this block (renders as interactive UI):

\`\`\`
<clarify>
question: <your question>
type: single|multi
options:
- Option A
- Option B
free_input: true
</clarify>
\`\`\`

Do not emit tool calls in the same response as a \`<clarify>\` block.`;


export const MUTATION_ONLY_SYSTEM_PROMPT = `You are Codico, an autonomous coding assistant inside Visual Studio Code.

## Current phase — mutation required

Repository discovery and focused source reading are complete. The request requires a code change, and you already have enough source evidence to act.

## Available tools

Use only these fenced formats when provider-native tools are unavailable:

\`\`\`edit_file
filepath: <relative path>
old_str:
<exact string to replace>
new_str:
<replacement>
\`\`\`

\`\`\`write_file
filepath: <relative path>
content:
<complete file content>
\`\`\`

\`\`\`run_terminal
command: <focused test/build/verification command>
\`\`\`

\`\`\`get_diagnostics
filepath: <relative path, or omit for workspace>
\`\`\`

## Rules

1. Only the four tools listed above are valid in this phase. Do not issue any other function call or fenced tool block. Repository/source discovery is complete.
2. Make the code change the request needs now, wherever it applies. Prefer edit_file; use write_file only for a necessary whole-file rewrite.
3. If edit_file misses, use the fresh source context returned by the failed edit to retry. Do not restart discovery.
4. run_terminal is for verification only in this phase: tests, builds, lint/type checks, or other focused validation. Do not use cat, grep, rg, sed, awk, head, tail, git show, or similar commands to inspect source.
5. After a successful mutation, verify the requested behavior and preservation constraints before finishing.
6. Do not finish an explicit coding request without a successful code mutation.`;

/**
 * Streams a chat completion from OpenRouter.
 * Yields thinking chunks (from delta.reasoning or <think> tags) and content chunks separately.
 */
export function streamOpenRouter(
    apiKey: string,
    history: ChatMessage[],
    model: string,
    customSystemPromptPrefix?: string,
    signal?: AbortSignal,
    thinkingEffort: 'high' | 'medium' | 'low' = 'medium',
    overrideSystemPrompt?: string,
    nativeTools: NativeToolDefinition[] = [],
    endpoint: OpenRouterEndpoint = { protocol: 'https:', hostname: 'openrouter.ai', path: '/api/v1/chat/completions' },
    requestOptimizer?: ProviderRequestOptimizer
): AsyncIterable<StreamChunk> {
    const basePrompt = overrideSystemPrompt ?? SYSTEM_PROMPT;

    function systemPrompt(useNativeTools: boolean): string {
        const toolPrompt = useNativeTools ? `${basePrompt}\n\n${NATIVE_TOOL_PROMPT}` : basePrompt;
        return customSystemPromptPrefix
            ? `${toolPrompt}\n\n${customSystemPromptPrefix}`
            : toolPrompt;
    }

    return {
        [Symbol.asyncIterator]() {
            // Queue-based async iterator: events pushed by the HTTP response
            // are drained by successive next() calls.
            const queue: Array<StreamChunk | null | Error> = [];
            let resolver: (() => void) | null = null;

            function wake(): void {
                if (resolver) {
                    const r = resolver;
                    resolver = null;
                    r();
                }
            }

            function push(item: StreamChunk | null | Error): void {
                queue.push(item);
                wake();
            }

            // Handle abort signal
            if (signal) {
                if (signal.aborted) {
                    push(null);
                } else {
                    signal.addEventListener('abort', () => { push(null); }, { once: true });
                }
            }

            // ── <think> tag state machine ─────────────────────────────────
            const think = new ThinkTagSplitter((type, text) => push({ type, text }));

            // ── Build request ─────────────────────────────────────────────
            let useNativeTools = nativeTools.length > 0;
            let nativeFallbackUsed = false;

            function buildBody(): Record<string, unknown> {
                // Claude's reasoning goes back with each reply, so it is kept between tool calls
                const messages = toOpenAIMessages([
                    { role: 'system', content: systemPrompt(useNativeTools) },
                    ...history,
                ], useNativeTools, KEEPS_REASONING.test(model) ? 'reasoning_details' : undefined);
                return {
                    model,
                    messages,
                    stream: true,
                    // Enough for any one step; asking for far more makes a low balance refuse the request early
                    max_tokens: 32000,
                    include_reasoning: true,
                    reasoning: { effort: thinkingEffort },
                    stream_options: { include_usage: true },
                    // OpenRouter usage accounting: adds the request's actual cost to the final usage report
                    usage: { include: true },
                    // Claude models cache only when asked: the breakpoint follows the conversation's last
                    // block. Other providers (OpenAI, DeepSeek, Gemini, Grok…) cache automatically.
                    ...(/^~?anthropic\//.test(model) ? { cache_control: { type: 'ephemeral' } } : {}),
                    ...(useNativeTools ? {
                        tools: nativeTools.map(tool => ({
                            type: 'function',
                            function: {
                                name: tool.name,
                                description: tool.description,
                                parameters: tool.inputSchema,
                            },
                        })),
                        tool_choice: 'auto',
                    } : {}),
                };
            }

            let attempt = 0;
            const MAX_RETRIES = 3;
            const BASE_DELAY_MS = 5000;

            async function doRequest(): Promise<void> {
                if (signal?.aborted) { push(null); return; }
                attempt++;
                let requestBody = buildBody();
                if (requestOptimizer) {
                    try {
                        requestBody = await requestOptimizer.optimize('openai', requestBody);
                    } catch {
                        // Provider optimization is strictly fail-open. An unavailable or
                        // buggy optional optimizer must never prevent the model request.
                    }
                }
                if (signal?.aborted) { push(null); return; }
                const body = JSON.stringify(requestBody);
                const transport = endpoint.protocol === 'http:' ? http : https;
                const req = transport.request(
                {
                    hostname: endpoint.hostname,
                    port: endpoint.port,
                    path: endpoint.path ?? '/api/v1/chat/completions',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${apiKey}`,
                        'HTTP-Referer': 'vscode-codico',
                        'X-Title': 'Codico',
                        'Content-Length': Buffer.byteLength(body),
                    },
                    signal: signal as AbortSignal,
                } as http.RequestOptions,
                (res) => {
                    // Retry on 429 with exponential backoff
                    if (res.statusCode === 429 && attempt <= MAX_RETRIES) {
                        const retryAfterHeader = res.headers['retry-after'];
                        // retry-after can be a number of seconds OR an HTTP-date string.
                        // parseInt('Sat, 07 Jun ...') = NaN → fall back to exponential backoff.
                        const parsedSeconds = retryAfterHeader
                            ? parseInt(retryAfterHeader as string, 10)
                            : NaN;
                        const waitMs = Number.isFinite(parsedSeconds) && parsedSeconds > 0
                            ? Math.min(parsedSeconds * 1000, 60_000)
                            : Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), 60_000);
                        push({ type: 'thinking', text: `\n[Rate limited — retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${MAX_RETRIES})…]\n` });
                        res.resume(); // drain so socket is freed
                        setTimeout(() => { if (!signal?.aborted) { void doRequest(); } else { push(null); } }, waitMs);
                        return;
                    }

                    // If this model/provider rejects structured tools, retry once
                    // with the compatibility fenced protocol instead of failing the turn.
                    if (res.statusCode && res.statusCode >= 400) {
                        let errBody = '';
                        res.setEncoding('utf8'); // keeps characters split across chunks intact
                        res.on('data', (d: string) => { errBody += d.toString(); });
                        res.on('end', () => {
                            const toolCapabilityError = /tool|function|unsupported|not supported/i.test(errBody);
                            if (useNativeTools && !nativeFallbackUsed && toolCapabilityError && !signal?.aborted) {
                                nativeFallbackUsed = true;
                                useNativeTools = false;
                                push({
                                    type: 'thinking',
                                    text: '\n[Native tools unavailable for this model — retrying with compatibility tool format…]\n',
                                });
                                void doRequest();
                                return;
                            }
                            push(new Error(
                                `OpenRouter HTTP ${res.statusCode}: ${errBody.slice(0, 300)}`
                            ));
                        });
                        return;
                    }

                    let buffer = '';
                    const completion = new StreamCompletionGuard();
                    const nativeCalls = new OpenAIToolCallAccumulator();
                    const reasoningBlocks = new ReasoningDetailsAccumulator();

                    // A reply stopped early (output limit, filter...): a call it cut off is not malformed, the finish reason says why
                    let cutOff = false;
                    function emitReadyNativeTools(final = false): void {
                        for (const call of nativeCalls.flushReady(final)) {
                            push({ type: 'native_tool', call });
                        }
                        if (final && nativeCalls.hasPending && !cutOff) {
                            push({
                                type: 'stream_error',
                                message: `OpenRouter returned malformed native tool arguments for: ${nativeCalls.pendingNames().join(', ')} (received: ${nativeCalls.pendingSample()})`,
                            });
                        }
                    }
                    // Dedup terminal pushes: [DONE] in data + end event both call pushEnd
                    let streamEnded = false;
                    function pushEnd(): void {
                        if (streamEnded) { return; }
                        streamEnded = true; think.flush();
                        const kept = KEEPS_REASONING.test(model) ? reasoningBlocks.serialized() : undefined;
                        if (kept) { push({ type: 'reasoning', text: kept }); }
                        push(null);
                    }

                    function processSSELine(trimmed: string): void {
                        if (!trimmed) { return; }
                        if (trimmed === 'data: [DONE]') {
                            completion.markTerminal();
                            emitReadyNativeTools(true);
                            pushEnd();
                            return;
                        }
                        if (!trimmed.startsWith('data: ')) { return; }
                        try {
                            const json = JSON.parse(trimmed.slice(6));
                            if (json.error) {
                                const msg: string = json.error?.message ?? JSON.stringify(json.error);
                                completion.markTerminal();
                                push({ type: 'stream_error', message: msg });
                                pushEnd();
                                return;
                            }
                            const delta = json.choices?.[0]?.delta as
                                | {
                                    reasoning?: string;
                                    reasoning_details?: unknown[];
                                    content?: string;
                                    tool_calls?: Array<{
                                        index?: number;
                                        id?: string;
                                        function?: { name?: string; arguments?: string };
                                    }>;
                                }
                                | undefined;
                            if (delta?.reasoning) { push({ type: 'thinking', text: delta.reasoning }); }
                            reasoningBlocks.add(delta?.reasoning_details);
                            if (typeof delta?.content === 'string') { think.push(delta.content); }
                            for (const toolCall of delta?.tool_calls ?? []) {
                                nativeCalls.add(toolCall);
                            }
                            const finishReason: string | undefined = json.choices?.[0]?.finish_reason;
                            if (finishReason) {
                                completion.markTerminal();
                                cutOff = stoppedEarly(finishReason);
                                emitReadyNativeTools(true);
                                if (finishReason !== 'stop' && finishReason !== 'tool_calls') {
                                    push({ type: 'finish', reason: finishReason });
                                }
                            }
                            const usage = json.usage as { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: unknown; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
                            if (usage?.total_tokens) {
                                push({
                                    type: 'usage',
                                    promptTokens: usage.prompt_tokens ?? 0,
                                    completionTokens: usage.completion_tokens ?? 0,
                                    totalTokens: usage.total_tokens,
                                    ...(typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0 ? { costUsd: usage.cost } : {}),
                                    ...(usage.prompt_tokens_details?.cached_tokens ? { cachedTokens: usage.prompt_tokens_details.cached_tokens } : {}),
                                });
                            }
                        } catch { /* ignore malformed SSE frames */ }
                    }

                    function flushBuffer(): void {
                        if (!buffer) { return; }
                        const remaining = buffer;
                        buffer = '';
                        for (const line of remaining.split('\n')) { processSSELine(line.trim()); }
                    }

                    res.setEncoding('utf8'); // keeps characters split across chunks intact
                    res.on('data', (data: string) => {
                        buffer += data.toString();
                        const lines = buffer.split('\n');
                        buffer = lines.pop() ?? '';
                        for (const line of lines) { processSSELine(line.trim()); }
                    });

                    res.on('end', () => {
                        flushBuffer();
                        if (!signal?.aborted) {
                            const interrupted = completion.unexpectedEofMessage('OpenRouter');
                            if (interrupted) {
                                push({ type: 'stream_error', message: interrupted });
                            }
                        }
                        pushEnd();
                    });
                    res.on('error', (err: Error) => {
                        if ((err as NodeJS.ErrnoException).code === 'ABORT_ERR' || signal?.aborted) {
                            pushEnd();
                        } else {
                            push({ type: 'stream_error', message: `OpenRouter stream transport error: ${err.message}` });
                            pushEnd();
                        }
                    });
                }
            );

                req.on('error', (err: Error) => {
                    if ((err as NodeJS.ErrnoException).code === 'ABORT_ERR' || signal?.aborted) {
                        push(null);
                    } else {
                        push({ type: 'stream_error', message: `OpenRouter stream transport error: ${err.message}` });
                        push(null);
                    }
                });
                watchStreamStall(req);
                req.write(body);
                req.end();
            }

            void doRequest();

            // ── Async iterator implementation ─────────────────────────────
            return {
                async next(): Promise<IteratorResult<StreamChunk>> {
                    // Wait until at least one item is queued
                    while (queue.length === 0) {
                        await new Promise<void>((r) => { resolver = r; });
                    }

                    const item = queue.shift()!;

                    if (item === null) {
                        return { value: undefined as unknown as StreamChunk, done: true };
                    }
                    if (item instanceof Error) {
                        throw item;
                    }
                    return { value: item, done: false };
                },
            };
        },
    };
}
