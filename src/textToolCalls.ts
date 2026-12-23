import { NativeToolCall, nativeToolSchema } from './nativeTools';

/**
 * Tool calls written in the text of a reply, in the formats models fall back on when they have no native tools,
 * or ignore Codico's own: each is read as the native call it stands for, so it runs instead of showing as text.
 *
 * - JSON: `{"name": "read_file", "arguments": {…}}` (also `parameters`, `args`, `input`; OpenAI's
 *   `{"type": "function", "function": {…}}`; a list of calls; `{"tool_calls": […]}`), at the start of a line, alone
 *   in a fence, or after a model's call token: Llama's `<|python_tag|>`, Mistral's `[TOOL_CALLS]`, `<functioncall>`.
 * - Tokens: DeepSeek's `<｜tool▁call▁begin｜>…<｜tool▁call▁end｜>`, Mistral's `[TOOL_CALLS]name[ARGS]{…}`, gpt-oss's
 *   `to=functions.name … <|message|>{…}<|call|>`, and the ReAct form `Action: name` / `Action Input: {…}`.
 * - Python: `read_file(filepath="a.ts")`, `[read_file(…), search_files(…)]`, `print(default_api.read_file(…))`, on a
 *   line of their own or in a `tool_code` fence (Gemma, Gemini, xLAM).
 *
 * (XML forms are read in xmlToolCalls.ts, Codico's own fences in toolParser.ts.) A call is only read where a call
 * can stand, and only when it names one of Codico's tools, so JSON, code or an example in an answer is never taken
 * for one.
 */

export interface TextToolCall {
    /** Index of the call's first character (its fence, token or wrapper included). */
    start: number;
    /** Index just past it. */
    end: number;
    call: NativeToolCall;
}

export interface TextToolScan {
    calls: TextToolCall[];
    /** Start of a call that has not ended yet (still streaming), or -1. */
    unclosedStart: number;
}

/** A tool's name as models write it (`functions.read_file`, `default_api.read_file`), if it is one of Codico's tools. */
export function knownTool(name: unknown): string | undefined {
    if (typeof name !== 'string') { return undefined; }
    const bare = name.trim().replace(/^(?:functions|default_api|tools?|api)\./, '');
    return nativeToolSchema(bare) ? bare : undefined;
}

// ── JSON ─────────────────────────────────────────────────────────────────────────────────────────────

/** Where the JSON object or array that starts at `start` ends (just past it): 'open' when not closed yet, 'invalid' when not JSON. */
export function jsonEnd(text: string, start: number): number | 'open' | 'invalid' {
    const closers: string[] = [];
    let inString = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\') { i++; } else if (ch === '"') { inString = false; }
            continue;
        }
        if (ch === '"') { inString = true; }
        else if (ch === '{' || ch === '[') { closers.push(ch === '{' ? '}' : ']'); }
        else if (ch === '}' || ch === ']') {
            if (closers.pop() !== ch) { return 'invalid'; }
            if (!closers.length) { return i + 1; }
        }
    }
    return 'open';
}

/** The keys a call object may have: any other key makes it data, not a call. */
const CALL_KEYS = new Set(['name', 'tool', 'tool_name', 'function', 'arguments', 'parameters', 'args', 'input', 'tool_input', 'type', 'id', 'call_id', 'index']);

function callFromJson(value: unknown): NativeToolCall | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { return null; }
    const outer = value as Record<string, unknown>;
    if (Object.keys(outer).some(key => !CALL_KEYS.has(key))) { return null; }
    // OpenAI's form: { "type": "function", "function": { "name": …, "arguments": "…" } }
    const inner = outer.function && typeof outer.function === 'object' && !Array.isArray(outer.function) ? outer.function as Record<string, unknown> : outer;
    const name = knownTool(inner.name ?? inner.tool ?? inner.tool_name ?? (typeof inner.function === 'string' ? inner.function : undefined));
    let args: unknown = inner.arguments ?? inner.parameters ?? inner.args ?? inner.input ?? inner.tool_input ?? {};
    if (typeof args === 'string') {
        try { args = args.trim() ? JSON.parse(args) : {}; } catch { return null; }
    }
    if (!name || !args || typeof args !== 'object' || Array.isArray(args)) { return null; }
    return { name, arguments: args as Record<string, unknown> };
}

/** The calls a JSON value stands for: a call object, a list of them, or an object holding `tool_calls`; null for anything else. */
export function callsFromJson(value: unknown): NativeToolCall[] | null {
    if (Array.isArray(value)) {
        const calls = value.map(callFromJson);
        return calls.length && calls.every(Boolean) ? calls as NativeToolCall[] : null;
    }
    const held = value && typeof value === 'object' ? (value as { tool_calls?: unknown }).tool_calls : undefined;
    if (Array.isArray(held) && Object.keys(value as object).length === 1) { return callsFromJson(held); }
    const call = callFromJson(value);
    return call ? [call] : null;
}

/** JSON that is still being written, and whose start already reads like a call (so its display waits). */
function startsLikeCall(text: string): boolean {
    return /^\s*\[?\s*\{\s*"(?:name|tool|tool_name|function|type)"\s*:/.test(text.slice(0, 300));
}

// Tokens and tags a model writes before the JSON of its calls
const JSON_PREFIX_RE = /^[ \t]*(?:(<\|python_tag\|>|\[TOOL_CALLS\]|<\|tool_calls?\|>|<functioncall>|<function_call>|functools)[ \t]*)?(?=[{[])/;
// A fence that may hold only a call
const JSON_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*(json|jsonc|tool_calls?|tool|function_calls?|functions?)?[ \t]*\r?\n/;

/** The JSON calls in `text`, from `from`, at line starts. */
export function scanJsonToolCalls(text: string, from = 0, final = false): TextToolScan {
    const calls: TextToolCall[] = [];
    for (let line = lineStartAtOrAfter(text, from); line < text.length; line = nextLine(text, line)) {
        const fence = JSON_FENCE_RE.exec(text.slice(line, line + 40));
        const prefix = fence ? null : JSON_PREFIX_RE.exec(text.slice(line, line + 40));
        if (!fence && !prefix) { continue; }
        let at = line + (fence ? fence[0].length : prefix![0].length);
        if (fence) {
            while (at < text.length && /[ \t\r\n]/.test(text[at])) { at++; }
            if (at >= text.length) {
                if (!final) { return { calls, unclosedStart: line }; }
                break;
            }
            if (text[at] !== '{' && text[at] !== '[') { continue; }
        }
        const end = jsonEnd(text, at);
        if (end === 'open') {
            // A call still being written waits; a value that does not read like one is shown as it comes
            if (!final && (fence || prefix![1] || startsLikeCall(text.slice(at)))) { return { calls, unclosedStart: line }; }
            if (final && (fence || prefix![1])) { break; }
            continue;
        }
        if (end === 'invalid') { continue; }
        let value: unknown;
        try { value = JSON.parse(text.slice(at, end)); } catch { continue; }
        const found = callsFromJson(value);
        if (!found) { continue; }
        let stop = end;
        if (fence) {
            // Nothing else may be in the fence: then its closing line ends the call
            const close = new RegExp(`^[ \\t]*\\r?\\n?[ \\t]*${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}[ \\t]*(?=\\r?\\n|$)`).exec(text.slice(end));
            if (!close) {
                if (!final && /^\s*$/.test(text.slice(end))) { return { calls, unclosedStart: line }; }
                continue;
            }
            stop = end + close[0].length;
        } else if (prefix![1] === '<functioncall>' || prefix![1] === '<function_call>') {
            const close = /^\s*<\/function_?call>/.exec(text.slice(end));
            if (close) { stop = end + close[0].length; }
        }
        found.forEach((call, i) => calls.push({ start: i === 0 ? line : stop, end: stop, call }));
        line = stop - 1; // the next line starts after the call
    }
    return { calls, unclosedStart: -1 };
}

/** The first line start at or after `from`. */
function lineStartAtOrAfter(text: string, from: number): number {
    if (from <= 0) { return 0; }
    if (text[from - 1] === '\n') { return from; }
    const next = text.indexOf('\n', from);
    return next === -1 ? text.length : next + 1;
}

function nextLine(text: string, at: number): number {
    const next = text.indexOf('\n', Math.max(at, 0));
    return next === -1 ? text.length : next + 1;
}

// ── Tokens ───────────────────────────────────────────────────────────────────────────────────────────

// DeepSeek's tokens, with their full-width bar and their block-character space (ASCII stand-ins accepted)
const DS = (word: string) => `<[｜|]${word.replace(/ /g, '[▁_ ]')}[｜|]>`;
const DEEPSEEK_CALL_RE = new RegExp(`${DS('tool call begin')}(?:function${DS('tool sep')})?([\\w.-]+)(?:${DS('tool sep')}|\\s)\\s*(?:\`\`\`(?:json)?\\s*)?(?=[{[])`, 'g');
const DEEPSEEK_CALL_END_RE = new RegExp(`^\\s*(?:\`\`\`\\s*)?${DS('tool call end')}`);
const DEEPSEEK_WRAP_BEGIN_RE = new RegExp(`${DS('tool calls begin')}\\s*$`);
const DEEPSEEK_WRAP_END_RE = new RegExp(`^\\s*${DS('tool calls end')}`);
// Mistral's newer form: [TOOL_CALLS]name[ARGS]{…}
const MISTRAL_ARGS_RE = /\[TOOL_CALLS\][ \t]*([\w.-]+)[ \t]*\[ARGS\][ \t]*(?=\{)/g;
// gpt-oss (harmony): …to=functions.name <|constrain|>json<|message|>{…}<|call|>
const HARMONY_RE = /to=functions\.([\w.-]+)[^\n]*?<\|message\|>[ \t]*(?=\{)/g;
// ReAct: "Action: name" then "Action Input: {…}"
const REACT_RE = /(^|\n)[ \t]*Action:[ \t]*([\w.-]+)[ \t]*\r?\n[ \t]*Action Input:[ \t]*(?=\{)/g;

/** The calls written with a model's call tokens (DeepSeek, Mistral, gpt-oss) or in the ReAct form, from `from`. */
export function scanTokenToolCalls(text: string, from = 0, final = false): TextToolScan {
    const calls: TextToolCall[] = [];
    let unclosedStart = -1;
    const read = (re: RegExp, nameGroup: number, startOf: (m: RegExpExecArray) => number, after: (end: number) => number, before: (start: number) => number) => {
        re.lastIndex = from;
        for (let m = re.exec(text); m; m = re.exec(text)) {
            const at = m.index + m[0].length;
            const end = jsonEnd(text, at);
            const start = before(startOf(m));
            if (end === 'open') {
                if (!final && (unclosedStart === -1 || start < unclosedStart)) { unclosedStart = start; }
                break;
            }
            if (end === 'invalid') { continue; }
            const name = knownTool(m[nameGroup]);
            let args: unknown;
            try { args = JSON.parse(text.slice(at, end)); } catch { continue; }
            if (!name || !args || typeof args !== 'object' || Array.isArray(args)) { continue; }
            calls.push({ start, end: after(end), call: { name, arguments: args as Record<string, unknown> } });
            re.lastIndex = end;
        }
    };
    const none = (n: number) => n;
    read(DEEPSEEK_CALL_RE, 1, m => m.index, end => {
        const closed = DEEPSEEK_CALL_END_RE.exec(text.slice(end));
        let stop = closed ? end + closed[0].length : end;
        const wrap = DEEPSEEK_WRAP_END_RE.exec(text.slice(stop));
        if (wrap) { stop += wrap[0].length; }
        return stop;
    }, start => {
        const wrap = DEEPSEEK_WRAP_BEGIN_RE.exec(text.slice(from, start));
        return wrap ? from + wrap.index : start;
    });
    read(MISTRAL_ARGS_RE, 1, m => m.index, none, none);
    read(HARMONY_RE, 1, m => {
        // The channel tokens before it on its line belong to the call
        const lineStart = text.lastIndexOf('\n', m.index) + 1;
        const first = text.slice(lineStart, m.index).indexOf('<|');
        return first === -1 ? m.index : lineStart + first;
    }, end => {
        const call = /^\s*<\|call\|>/.exec(text.slice(end));
        return call ? end + call[0].length : end;
    }, none);
    read(REACT_RE, 2, m => m.index + m[1].length, none, none);
    calls.sort((a, b) => a.start - b.start);
    return { calls, unclosedStart };
}

// ── Python ───────────────────────────────────────────────────────────────────────────────────────────

const FAIL = Symbol('not Python');
type Parsed = unknown | typeof FAIL;

/** A reader of Python literals and calls over `s`. */
class PythonReader {
    i = 0;
    constructor(private readonly s: string) {}
    space(): void { while (this.i < this.s.length && /\s/.test(this.s[this.i])) { this.i++; } }
    done(): boolean { this.space(); return this.i >= this.s.length; }
    eat(text: string): boolean { this.space(); if (this.s.startsWith(text, this.i)) { this.i += text.length; return true; } return false; }
    name(): string | undefined {
        this.space();
        const m = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*/.exec(this.s.slice(this.i));
        if (!m) { return undefined; }
        this.i += m[0].length;
        return m[0];
    }
    value(): Parsed {
        this.space();
        const rest = this.s.slice(this.i);
        const constant = /^(True|False|None|true|false|null)\b/.exec(rest);
        if (constant) { this.i += constant[0].length; return constant[1] === 'True' || constant[1] === 'true' ? true : constant[1] === 'False' || constant[1] === 'false' ? false : null; }
        const number = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
        if (number) { this.i += number[0].length; return Number(number[0]); }
        const quote = /^([rRuU]?)('''|"""|'|")/.exec(rest);
        if (quote) { return this.string(quote[1].toLowerCase() === 'r', quote[2], quote[0].length); }
        if (this.eat('[') || this.eat('(')) {
            const close = this.s[this.i - 1] === '[' ? ']' : ')';
            const items: unknown[] = [];
            while (!this.eat(close)) {
                const item = this.value();
                if (item === FAIL) { return FAIL; }
                items.push(item);
                if (!this.eat(',') && !(this.space(), this.s[this.i] === close)) { return FAIL; }
            }
            return items;
        }
        if (this.eat('{')) {
            const object: Record<string, unknown> = {};
            while (!this.eat('}')) {
                const key = this.value();
                if (key === FAIL || (typeof key !== 'string' && typeof key !== 'number') || !this.eat(':')) { return FAIL; }
                const item = this.value();
                if (item === FAIL) { return FAIL; }
                object[String(key)] = item;
                if (!this.eat(',') && !(this.space(), this.s[this.i] === '}')) { return FAIL; }
            }
            return object;
        }
        return FAIL;
    }
    private string(raw: boolean, quote: string, skip: number): Parsed {
        let i = this.i + skip;
        let out = '';
        while (i < this.s.length) {
            if (this.s.startsWith(quote, i)) { this.i = i + quote.length; return out; }
            const ch = this.s[i];
            if (ch === '\\' && !raw && i + 1 < this.s.length) {
                const next = this.s[i + 1];
                const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', "'": "'", '"': '"' };
                if (next in simple) { out += simple[next]; i += 2; continue; }
                const hex = /^(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4}))/.exec(this.s.slice(i + 1));
                if (hex) { out += String.fromCharCode(parseInt(hex[1] ?? hex[2], 16)); i += 1 + hex[0].length; continue; }
                out += ch + next; i += 2; continue;
            }
            if (ch === '\n' && quote.length === 1) { return FAIL; }
            out += ch; i++;
        }
        return FAIL;
    }
}

/**
 * The calls written as Python, one after the other (commas between them, `[…]` around them, `print(…)` around
 * each allowed): `read_file(filepath="a.ts")`. Null unless all of `source` is calls of Codico's tools, with keyword
 * arguments (or the values of the tool's required parameters, in order).
 */
export function pythonCalls(source: string): NativeToolCall[] | null {
    let text = source.trim();
    if (text.startsWith('[') && text.endsWith(']')) { text = text.slice(1, -1); }
    const reader = new PythonReader(text);
    const calls: NativeToolCall[] = [];
    while (!reader.done()) {
        if (calls.length && !reader.eat(',')) { return null; }
        if (reader.done()) { break; }
        const printed = reader.eat('print(');
        const name = knownTool(reader.name());
        if (!name || !reader.eat('(')) { return null; }
        const schema = nativeToolSchema(name) as { properties?: Record<string, unknown>; required?: string[] } | undefined;
        const args: Record<string, unknown> = {};
        const positional: unknown[] = [];
        while (!reader.eat(')')) {
            const mark = reader.i;
            const key = reader.name();
            if (key && reader.eat('=') && !reader.eat('=')) {
                const value = reader.value();
                if (value === FAIL) { return null; }
                args[key] = value;
            } else {
                reader.i = mark;
                const value = reader.value();
                if (value === FAIL) { return null; }
                positional.push(value);
            }
            if (!reader.eat(',')) { if (!reader.eat(')')) { return null; } break; }
        }
        // Values given without names: the tool's required parameters, in order
        const required = schema?.required ?? [];
        if (positional.length > required.length) { return null; }
        positional.forEach((value, i) => { args[required[i]] = value; });
        if (printed && !reader.eat(')')) { return null; }
        calls.push({ name, arguments: args });
    }
    return calls.length ? calls : null;
}

// A fence that holds calls written as Python
const PYTHON_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*(tool_code|tool_call|tool|python|py)?[ \t]*\r?\n/;
// A line that may be calls written as Python: it starts with a name (or `[`, `print(`) and ends with `)` or `)]`
const PYTHON_LINE_RE = /^[ \t]*(?:\[\s*)?(?:print\(\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\(.*\)\s*\]?[ \t]*$/;

/** The calls written as Python, from `from`: in a fence that holds nothing else, or on a line of their own. */
export function scanPythonToolCalls(text: string, from = 0, final = false): TextToolScan {
    const calls: TextToolCall[] = [];
    for (let line = lineStartAtOrAfter(text, from); line < text.length; line = nextLine(text, line)) {
        const lineEnd = text.indexOf('\n', line);
        const fence = PYTHON_FENCE_RE.exec(text.slice(line, line + 40));
        if (fence) {
            const body = line + fence[0].length;
            const close = new RegExp(`(^|\\n)[ \\t]*${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}[ \\t]*(?=\\r?\\n|$)`, 'g');
            close.lastIndex = body - 1;
            const m = close.exec(text);
            if (!m) {
                // Still being written: a tool_code fence waits; another one is only code until it is known to be calls
                if (!final && fence[2] && /^tool/.test(fence[2])) { return { calls, unclosedStart: line }; }
                if (!final && fence[2] && /^py/.test(fence[2]) && pythonCalls(text.slice(body).split('\n')[0] || '') !== null) { return { calls, unclosedStart: line }; }
                break;
            }
            const stop = m.index + m[0].length;
            const lines = text.slice(body, m.index + m[1].length).split('\n').map(l => l.trim()).filter(Boolean);
            const found = lines.length ? lines.map(pythonCalls) : [null];
            if (found.every(Boolean)) {
                const all = (found as NativeToolCall[][]).flat();
                all.forEach((call, i) => calls.push({ start: i === 0 ? line : stop, end: stop, call }));
            }
            line = stop - 1;
            continue;
        }
        const content = text.slice(line, lineEnd === -1 ? text.length : lineEnd);
        const m = PYTHON_LINE_RE.exec(content);
        if (!m || !knownTool(m[1])) { continue; }
        if (lineEnd === -1 && !final) { return { calls, unclosedStart: line }; } // the line may go on
        const found = pythonCalls(content);
        if (!found) { continue; }
        const stop = lineEnd === -1 ? text.length : lineEnd;
        found.forEach((call, i) => calls.push({ start: i === 0 ? line : stop, end: stop, call }));
    }
    return { calls, unclosedStart: -1 };
}

/** All the calls of this module's formats, from `from`, in order; the first call still open, if one is. */
export function scanTextToolCalls(text: string, from = 0, final = false): TextToolScan {
    const scans = [scanJsonToolCalls(text, from, final), scanTokenToolCalls(text, from, final), scanPythonToolCalls(text, from, final)];
    const open = scans.map(scan => scan.unclosedStart).filter(at => at !== -1);
    return {
        calls: scans.flatMap(scan => scan.calls).sort((a, b) => a.start - b.start || a.end - b.end),
        unclosedStart: open.length ? Math.min(...open) : -1,
    };
}

/**
 * Starts of what may become such a call on the last line of `text`, still being written: a model's special token
 * (`<|python_tag|>`, gpt-oss's `<|start|>…`, DeepSeek's `<｜tool▁…`), which never starts prose, `[TOOL_`, `Action:`.
 */
export const TEXT_CALL_OPENERS = ['<|', '<｜', '[TOOL_CALLS]', '<functioncall>', '<function_call>', 'Action:'];
