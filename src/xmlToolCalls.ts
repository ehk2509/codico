import { getNativeToolDefinitions, invalidNativeCallResult, NativeToolCall, nativeToolCallToToolCall, nativeToolSchema } from './nativeTools';
import { scanTextToolCalls, TEXT_CALL_OPENERS, callsFromJson, knownTool } from './textToolCalls';
import { parseToolBody, scanToolFences, ToolCall, unreadableFenceResult } from './toolParser';

/**
 * Tool calls written in the XML syntax models of the Qwen family are trained on, which they fall back to
 * in Codico's text tool format (seen with Qwen3 30B A3B on Ollama):
 *
 *     <tool_call>
 *     <function=search_files>
 *     <parameter=pattern>
 *     toLocaleString
 *     </parameter>
 *     </function>
 *     </tool_call>
 *
 * and the JSON form of the same wrapper (`<tool_call>{"name": …, "arguments": {…}}</tool_call>`), and the form
 * Claude models write when they have no native tools (Codico's Claude Code provider runs them without):
 *
 *     <invoke name="list_directory">
 *     <parameter name="dirpath">.</parameter>
 *     </invoke>
 *
 * alone or several in a `function_calls` element, each tag name possibly with a namespace prefix (`x:invoke`);
 * GLM's `<tool_call>name` with `<arg_key>`/`<arg_value>` pairs, and Llama's `<function=name>{"key": …}</function>`.
 * (The JSON, token and Python forms of other models are read in textToolCalls.ts.)
 * They are read as the native call they stand for, so they run instead of showing as text. A call is only read
 * at the start of a line, so a reply that mentions `<tool_call>` in a sentence is left alone.
 */

export interface XmlToolCall {
    /** Index of the opening tag. */
    start: number;
    /** Index just past the closing tag. */
    end: number;
    call: NativeToolCall;
}

export interface XmlToolScan {
    calls: XmlToolCall[];
    /** Start of a call that has not been closed yet (still streaming), or -1. */
    unclosedStart: number;
}

const OPEN_RE = /(^|\n)[ \t]*(<tool_call>|<function=([\w.-]+)>|<(?:[\w-]+:)?invoke\s+name=["']([\w.-]+)["']\s*>)/g;
const INVOKE_CLOSE_RE = /<\/(?:[\w-]+:)?invoke\s*>/g;
// Claude's wrapper around its calls: part of the calls it holds, so not shown as text
const WRAPPER_OPEN_BEFORE_RE = /(?:^|\n)[ \t]*<(?:[\w-]+:)?function_calls>[ \t]*\r?\n?[ \t]*$/;
const WRAPPER_CLOSE_AFTER_RE = /^[ \t]*\r?\n?[ \t]*<\/(?:[\w-]+:)?function_calls>/;
const OPENERS = ['<tool_call>', '<function=', '<invoke name=', '<function_calls>'];

/**
 * Finds the XML tool calls in model output, from `from`. A call still open at the end is reported as
 * unclosed, unless `final` is set because the stream ended: a call whose last parameter is complete
 * is then taken as it is (models often stop without the closing tags).
 */
export function scanXmlToolCalls(text: string, from = 0, final = false): XmlToolScan {
    const calls: XmlToolCall[] = [];
    let pos = from;
    for (;;) {
        OPEN_RE.lastIndex = pos;
        const open = OPEN_RE.exec(text);
        if (!open) { return { calls, unclosedStart: -1 }; }
        let start = open.index + open[0].length - open[2].length;
        const bodyStart = start + open[2].length;
        const invoke = open[4];
        const wrapped = open[2] === '<tool_call>';
        // Where the call's body ends, and its closing tag
        let close: number, closeLength: number;
        if (invoke) {
            INVOKE_CLOSE_RE.lastIndex = bodyStart;
            const found = INVOKE_CLOSE_RE.exec(text);
            [close, closeLength] = found ? [found.index, found[0].length] : [-1, 0];
        } else {
            const closeTag = wrapped ? '</tool_call>' : '</function>';
            [close, closeLength] = [text.indexOf(closeTag, bodyStart), closeTag.length];
        }
        let end: number;
        let inner: string;
        if (close === -1) {
            if (!final) { return { calls, unclosedStart: start }; }
            end = text.length;
            inner = text.slice(bodyStart);
        } else {
            end = close + closeLength;
            inner = text.slice(bodyStart, close);
        }
        const call = invoke ? readInvoke(invoke, inner) : wrapped ? readWrapped(inner) : readFunction(open[3], inner);
        if (call && invoke) {
            // The wrapper's tags around Claude's calls belong to them
            const before = WRAPPER_OPEN_BEFORE_RE.exec(text.slice(pos, start));
            if (before) { start = pos + before.index + (before[0].startsWith('\n') ? 1 : 0); }
            const after = WRAPPER_CLOSE_AFTER_RE.exec(text.slice(end));
            if (after) { end += after[0].length; }
        }
        if (call) { calls.push({ start, end, call }); }
        pos = call ? end : bodyStart;
    }
}

/**
 * How much of the end of `text` to hold back from display: the start of a line that may still become
 * an opening tag (`<tool_c`), so the raw tag is not shown before it is known to be a call.
 */
export function partialXmlOpenerLength(text: string): number {
    const m = /(?:^|\n)[ \t]*(<[\w=]*)$/.exec(text);
    if (!m) { return 0; }
    return OPENERS.some(opener => opener.startsWith(m[1]) || m[1].startsWith(opener)) ? m[1].length : 0;
}

/** The inside of `<tool_call>…</tool_call>`: a `<function=…>` block, a JSON object, or GLM's name with key/value pairs. */
function readWrapped(inner: string): NativeToolCall | null {
    const fn = /<function=([\w.-]+)>/.exec(inner);
    if (fn) {
        const bodyStart = fn.index + fn[0].length;
        const close = inner.indexOf('</function>', bodyStart);
        return readFunction(fn[1], inner.slice(bodyStart, close === -1 ? undefined : close));
    }
    // GLM: the tool's name, then <arg_key>…</arg_key><arg_value>…</arg_value> pairs; or the name, then its arguments as JSON
    const named = /^\s*([\w.-]+)\s*(?=<arg_key>|\{|$)/.exec(inner);
    const tool = named && knownTool(named[1]);
    if (tool && named) {
        const rest = inner.slice(named[0].length).trim();
        if (rest.startsWith('{')) {
            try {
                const args = JSON.parse(rest);
                return args && typeof args === 'object' && !Array.isArray(args) ? { name: tool, arguments: args } : null;
            } catch { return null; }
        }
        const properties = (nativeToolSchema(tool)?.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
        const args: Record<string, unknown> = {};
        const pair = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)(?:<\/arg_value>|$)/g;
        for (let m = pair.exec(rest); m; m = pair.exec(rest)) { args[m[1].trim()] = typed(m[2], properties[m[1].trim()]?.type); }
        return { name: tool, arguments: args };
    }
    try {
        const json = JSON.parse(inner.trim()) as { name?: unknown; arguments?: unknown; parameters?: unknown };
        let args = json.arguments ?? json.parameters ?? {};
        if (typeof args === 'string') { args = JSON.parse(args); }
        if (typeof json.name !== 'string' || typeof args !== 'object' || args === null || Array.isArray(args)) { return callsFromJson(json)?.[0] ?? null; }
        return { name: json.name, arguments: args as Record<string, unknown> };
    } catch {
        return null;
    }
}

/** The parameters of Claude's `invoke` element, typed by the tool's schema. */
function readInvoke(name: string, body: string): NativeToolCall {
    const args: Record<string, unknown> = {};
    const properties = (nativeToolSchema(name)?.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
    // A value runs to its closing tag, or to the next parameter (or the end) when the model left the closing tag out
    const parts = body.split(/<(?:[\w-]+:)?parameter\s+name=["']([\w.-]+)["']\s*>/);
    for (let i = 1; i < parts.length; i += 2) {
        const raw = parts[i + 1]
            .replace(/<\/(?:[\w-]+:)?parameter\s*>[\s\S]*$/, '')
            .replace(/^\r?\n/, '')
            .replace(/\r?\n$/, '');
        args[parts[i]] = typed(raw, properties[parts[i]]?.type);
    }
    return { name, arguments: args };
}

/** The parameters of a `<function=name>` block, typed by the tool's schema; or its arguments as JSON (Llama). */
function readFunction(name: string, body: string): NativeToolCall {
    if (body.trim().startsWith('{')) {
        try {
            const json = JSON.parse(body.trim());
            if (json && typeof json === 'object' && !Array.isArray(json)) { return { name, arguments: json }; }
        } catch { /* parameters after all */ }
    }
    const args: Record<string, unknown> = {};
    const properties = (nativeToolSchema(name)?.properties ?? {}) as Record<string, { type?: unknown } | undefined>;
    // A value runs to its closing tag, or to the next parameter when the model left the closing tag out
    const parts = body.split(/<parameter=([\w.-]+)>/);
    for (let i = 1; i < parts.length; i += 2) {
        const key = parts[i];
        const raw = parts[i + 1]
            .replace(/<\/parameter>[\s\S]*$/, '')
            .replace(/^\r?\n/, '')
            .replace(/\r?\n$/, '');
        args[key] = typed(raw, properties[key]?.type);
    }
    return { name, arguments: args };
}

function typed(raw: string, type: unknown): unknown {
    const text = raw.trim();
    switch (type) {
        case 'boolean':
            return /^true$/i.test(text) ? true : /^false$/i.test(text) ? false : raw;
        case 'integer':
        case 'number':
            return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : raw;
        case 'array':
        case 'object':
            // Not JSON: a list is one item per line ("- " bullets allowed)
            try { return JSON.parse(text); } catch { return type === 'array' ? text.split('\n').map(line => line.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean) : raw; }
        default:
            return raw;
    }
}

/** A tool call found in model output, either kind; a string is the error said back for a block that could not be used. */
export interface WrittenToolCall { start: number; end: number; tool: ToolCall | string }

/**
 * The tool calls written in the text from `from`, in any of the forms read (Codico's fences, XML, JSON, tokens,
 * Python), in the order written. What is inside another call (a fence in a parameter, a tag or JSON in a written
 * file) is content, as is anything after a call that is still open.
 */
export function writtenToolCalls(text: string, from = 0, final = false): WrittenToolCall[] {
    const fences = scanToolFences(text, from, final);
    const xml = scanXmlToolCalls(text, from, final);
    const others = scanTextToolCalls(text, from, final);
    const found: WrittenToolCall[] = [
        ...fences.fences.map(f => ({ start: f.start, end: f.end, tool: parseToolBody(f.type, f.body)[0] ?? unreadableFenceResult(f.type) })),
        ...[...xml.calls, ...others.calls].map(x => ({ start: x.start, end: x.end, tool: nativeToolCallToToolCall(x.call) ?? invalidNativeCallResult(x.call) })),
    ].sort((a, b) => a.start - b.start || b.end - a.end);
    const open = [fences.unclosedStart, xml.unclosedStart, others.unclosedStart].filter(at => at !== -1);
    const openAt = open.length ? Math.min(...open) : Infinity;
    const calls: WrittenToolCall[] = [];
    let reached = -Infinity;
    for (const call of found) {
        if (call.start < reached || call.start > openAt) { continue; }
        calls.push(call);
        reached = Math.max(reached, call.end);
    }
    return calls;
}

/** Where a written call still open starts (any form but Codico's fences, which toolParser.ts reports), or -1. */
export function openWrittenCallStart(text: string, from = 0): number {
    const open = [scanXmlToolCalls(text, from, false).unclosedStart, scanTextToolCalls(text, from, false).unclosedStart].filter(at => at !== -1);
    return open.length ? Math.min(...open) : -1;
}

/** The names of Codico's tools, for a line that may still become a call written as Python (`rea` of `read_file(`). */
const TOOL_NAMES = getNativeToolDefinitions(false, true).map(tool => tool.name);

/**
 * How much of the end of `text` to hold back: a last line still being written that may become the start of a written
 * call, in any form: a tag or token (`<tool_c`, `[TOOL_`), a fence, a JSON value, or a tool's name written as Python
 * (`rea`, `read_file(path=`). Prose goes on streaming as it comes.
 */
export function partialCallOpenerLength(text: string): number {
    const m = /(?:^|\n)[ \t]*([^\n]*)$/.exec(text);
    const line = m ? m[1] : '';
    if (!line) { return 0; }
    if ([...OPENERS, ...TEXT_CALL_OPENERS].some(opener => opener.startsWith(line) || line.startsWith(opener))) { return line.length; }
    if (/^(`{1,}|~{1,}|[{[])/.test(line)) { return line.length; }
    // The whole line: a tool's name or its start, or the name and an open argument list
    const python = /^(?:\[\s*)?(?:print\(\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)(\(.*)?$/.exec(line);
    if (python && (python[2] ? knownTool(python[1]) : TOOL_NAMES.some(name => name.startsWith(python[1])))) { return line.length; }
    return partialXmlOpenerLength(text);
}

/** Where display must stop: before a written call still open, or a line that may become one (`<tool_c`, `[TOOL_`). */
export function xmlDisplayLimit(text: string, from: number): number {
    const open = openWrittenCallStart(text, from);
    return Math.min(open === -1 ? text.length : open, text.length - partialCallOpenerLength(text.slice(from)));
}

/**
 * How much of a reply being streamed may be shown, its calls dispatched up to `from`: not a last ``` that may still
 * become a tool fence (nothing after it yet, or a tool name's first letter with no newline), so a language fence such
 * as ```bash shows as it comes; nor one or two trailing backticks that may start one; nor the body of a tool fence still
 * open (dispatched once complete, or dropped if the stream is cut off), whose start is `openFence` (-1 for none); nor a
 * written call still open, or a line that may become one.
 */
export function streamedDisplayLimit(text: string, from: number): { limit: number; openFence: number } {
    const tail = text.slice(from);
    const lastTriple = tail.lastIndexOf('```');
    let limit = text.length;
    if (lastTriple === -1) {
        const ticks = tail.match(/`+$/)?.[0].length ?? 0;
        if (ticks > 0 && ticks < 3) { limit -= ticks; }
    } else {
        const after = tail.slice(lastTriple + 3);
        if (after.length === 0 || (/^[wrslfesgbmdu]/.test(after) && !after.includes('\n'))) { limit = from + lastTriple; }
    }
    const openFence = scanToolFences(text, from, false).unclosedStart;
    return { limit: Math.min(limit, xmlDisplayLimit(text, from), openFence === -1 ? text.length : openFence), openFence };
}
