import type { ChatMessage } from './openRouterClient';

/** Allow tool output about 35% of the window, estimating three code characters per token. */
export function toolResultBudget(contextTokens?: number): number | undefined {
    return contextTokens ? Math.floor(contextTokens * 3 * 0.35) : undefined;
}

/** Editor reads must see exactly the lines the next model request will retain. */
export function projectEditorHistory(history: ChatMessage[], contextTokens?: number): HistoryProjection {
    return projectHistoryForModel(history, { maxToolChars: toolResultBudget(contextTokens) });
}

export interface HistoryProjection {
    history: ChatMessage[];
    omittedMessages: number;
    omittedChars: number;
}

export interface HistoryProjectionOptions {
    recentMessages?: number;
    /** Total character allowance for tool output, including the most recent batch. */
    maxToolChars?: number;
    largeResultChars?: number;
    maxLargeResultChars?: number;
    preserveNewestLargeResults?: number;
    preserveNewestTargetResults?: number;
    maxWorkingSetChars?: number;
    /** Characters of file reads that are still current (see `currentReads`) kept whatever their age. */
    maxCurrentReadChars?: number;
}

/** Shorter results cost less than the note that would replace them. */
const MIN_DEDUPLICATED_CHARS = 400;
const DUPLICATE_MARKER = '[Result omitted: identical to a later result in this conversation (the content was unchanged when it was read again).]';

function compactMarker(label: string, omittedChars: number): string {
    return `[${label} compacted: ${omittedChars.toLocaleString('en-US')} chars omitted from older context. Re-run the tool only if exact content is still needed.]`;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
    const value = args[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
    const value = args[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nativeCallTarget(name: string, args: Record<string, unknown>): string | null {
    switch (name) {
        case 'read_file': {
            const filepath = stringArg(args, 'filepath');
            if (!filepath) { return null; }
            const start = numberArg(args, 'start_line');
            const end = numberArg(args, 'end_line');
            const range = start || end ? `:${start ?? 1}-${end ?? '*'}` : '';
            return `read_file:${filepath}${range}`;
        }
        case 'list_directory': {
            const dirpath = stringArg(args, 'dirpath');
            return dirpath ? `list_directory:${dirpath}` : null;
        }
        case 'search_files': {
            const pattern = stringArg(args, 'pattern');
            if (!pattern) { return null; }
            return `search_files:${pattern}:${stringArg(args, 'glob') ?? ''}`;
        }
        case 'search_code': {
            const query = stringArg(args, 'query');
            return query ? `search_code:${query}:${stringArg(args, 'path') ?? ''}` : null;
        }
        case 'find_files': {
            const pattern = stringArg(args, 'pattern');
            if (!pattern) { return null; }
            return `find_files:${pattern}:${stringArg(args, 'dirpath') ?? ''}`;
        }
        case 'get_diagnostics':
            return `get_diagnostics:${stringArg(args, 'filepath') ?? 'workspace'}`;
        case 'lsp_symbol': {
            const query = stringArg(args, 'query');
            return query ? `lsp_symbol:${query}` : null;
        }
        default:
            return null;
    }
}

function callTargets(history: ChatMessage[]): Map<string, string> {
    const targets = new Map<string, string>();

    for (const message of history) {
        if (message.role !== 'assistant' || !message.nativeToolCalls) { continue; }
        for (const call of message.nativeToolCalls) {
            if (!call.id) { continue; }
            const target = nativeCallTarget(call.name, call.arguments ?? {});
            if (target) { targets.set(call.id, target); }
        }
    }

    return targets;
}

function compatibilityTarget(content: string): string | null {
    const firstLine = content.split('\n', 1)[0] ?? '';
    const read = /^\[read_file:\s*([^\]]+?)(?:\s+lines\s+(\d+)–(\d+)\s+of\s+\d+)?\]$/i.exec(firstLine);
    if (read) {
        const range = read[2] && read[3] ? `:${read[2]}-${read[3]}` : '';
        return `read_file:${read[1].trim()}${range}`;
    }

    const generic = /^\[([a-z_]+):\s*([^\]]+)\]/i.exec(firstLine);
    return generic ? `${generic[1]}:${generic[2].trim()}` : null;
}

function resultTarget(
    message: ChatMessage,
    targetsByCallId: Map<string, string>,
): string | null {
    if (message.role === 'tool') {
        return targetsByCallId.get(message.toolCallId) ?? `${message.toolName}:${message.toolCallId}`;
    }

    if (message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('[Tool Results]')) {
        return compatibilityTarget(message.content.slice('[Tool Results]'.length).trimStart());
    }

    return null;
}

const cleanPath = (value: string) => value.trim().replace(/\\/g, '/').replace(/^\.\//, '');

interface ReadResult { path: string; from: number; to: number; whole: boolean }

/** A tool result that is one file read: which file and which lines it holds. */
function readResult(content: string): ReadResult | null {
    const header = /^(?:\[Tool Results\]\s*)?\[read_file: ([^\n\]]+?) lines (\d+)\u2013(\d+) of \d+([^\n\]]*)\]/.exec(content);
    if (!header) { return null; }
    // Only a read that carries all of its lines can stand in for an older one
    return { path: cleanPath(header[1]), from: Number(header[2]), to: Number(header[3]), whole: !header[4].includes('are left out') };
}

/** For each file, the positions in the history where an edit or a write to it succeeded. */
function editPositions(history: ChatMessage[]): Map<string, number[]> {
    const edits = new Map<string, number[]>();
    const applied = /\[(?:edit_file: ([^\n\]]+?)\] Edit applied|write_file: ([^\n\]]+?)\] Written)/g;
    history.forEach((message, index) => {
        if ((message.role !== 'tool' && message.role !== 'user') || typeof message.content !== 'string') { return; }
        if (!message.content.includes('_file: ')) { return; }
        applied.lastIndex = 0;
        let found: RegExpExecArray | null;
        while ((found = applied.exec(message.content)) !== null) {
            const path = cleanPath(found[1] ?? found[2]);
            edits.set(path, [...(edits.get(path) ?? []), index]);
        }
    });
    return edits;
}

/**
 * Builds a provider-facing copy of conversation history without mutating the
 * canonical session history.
 *
 * Compaction is working-set aware: the newest large result for several distinct
 * tool targets is retained even after it falls outside the last few messages.
 * This prevents an agent from forgetting a source file it just inspected and
 * then repeatedly re-reading it because a different large result became newer.
 *
 * File reads are treated apart from other results: a read stays as long as it is
 * current, that is, the file has not been edited since and no later read holds the
 * same lines. Replacing such a read with a note only makes the agent read the file
 * again, which costs a whole request to save part of one. Their total size is bounded;
 * past that, the oldest go first. A read made stale by an edit, or repeated by a later
 * read, is trimmed like any other old result.
 */
export function projectHistoryForModel(
    history: ChatMessage[],
    options: HistoryProjectionOptions = {},
): HistoryProjection {
    const recentMessages = Math.max(2, options.recentMessages ?? 6);
    const largeResultChars = Math.max(1000, options.largeResultChars ?? 6000);
    const maxLargeResultChars = Math.max(largeResultChars, options.maxLargeResultChars ?? 40_000);
    const preserveNewestLargeResults = Math.max(0, options.preserveNewestLargeResults ?? 1);
    const preserveNewestTargetResults = Math.max(0, options.preserveNewestTargetResults ?? 6);
    const maxWorkingSetChars = Math.max(maxLargeResultChars, options.maxWorkingSetChars ?? 80_000);
    const maxCurrentReadChars = Math.max(0, options.maxCurrentReadChars ?? 120_000);
    const edits = editPositions(history);
    // Reads met so far (they are later in the conversation), per file
    const laterReads = new Map<string, ReadResult[]>();
    let currentReadChars = 0;
    const recentStart = Math.max(0, history.length - recentMessages);
    const targetsByCallId = callTargets(history);

    let omittedMessages = 0;
    let omittedChars = 0;
    let retainedLargeChars = 0;
    let retainedWorkingSetChars = 0;
    let preservedLargeResults = 0;
    let preservedTargetResults = 0;
    const seenTargets = new Set<string>();
    // Results seen later in the conversation: an older identical copy is sent only once
    const laterResults = new Set<string>();
    const projected = [...history];

    for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index];
        const isNativeTool = message.role === 'tool';
        const isCompatibilityTool =
            message.role === 'user' &&
            typeof message.content === 'string' &&
            message.content.startsWith('[Tool Results]');
        if (!isNativeTool && !isCompatibilityTool) { continue; }

        const content = message.content as string;
        // The same result again (e.g. a file re-read while unchanged): keep only the newest copy
        if (content.length >= MIN_DEDUPLICATED_CHARS) {
            if (laterResults.has(content)) {
                omittedMessages++;
                omittedChars += content.length;
                projected[index] = { ...message, content: DUPLICATE_MARKER };
                continue;
            }
            laterResults.add(content);
        }
        const read = readResult(content);
        const stale = !!read && (edits.get(read.path) ?? []).some(position => position > index);
        const repeated = !!read && (laterReads.get(read.path) ?? []).some(later => later.whole && later.from <= read.from && later.to >= read.to);
        if (read && !stale) { laterReads.set(read.path, [...(laterReads.get(read.path) ?? []), read]); }
        if (content.length <= largeResultChars) { continue; }
        // A current read is kept whatever came after it, within the budget for such reads
        if (read && !stale && !repeated && currentReadChars + content.length <= maxCurrentReadChars) {
            currentReadChars += content.length;
            continue;
        }

        const target = resultTarget(message, targetsByCallId);
        const newestForTarget = Boolean(target && !seenTargets.has(target));
        if (target) { seenTargets.add(target); }

        const preserveNewest = preservedLargeResults < preserveNewestLargeResults;
        const preserveTarget =
            newestForTarget &&
            preservedTargetResults < preserveNewestTargetResults &&
            retainedWorkingSetChars + content.length <= maxWorkingSetChars;
        const withinRecentBudget =
            index >= recentStart &&
            retainedLargeChars + content.length <= maxLargeResultChars;

        if (preserveNewest || preserveTarget || withinRecentBudget) {
            preservedLargeResults++;
            retainedLargeChars += content.length;
            if (preserveTarget) {
                preservedTargetResults++;
                retainedWorkingSetChars += content.length;
            }
            continue;
        }

        omittedMessages++;
        omittedChars += content.length;
        projected[index] = isNativeTool
            ? {
                ...message,
                content: compactMarker(`prior ${message.toolName} result`, content.length),
            }
            : {
                ...message,
                content: compactMarker('prior compatibility tool results', content.length),
            };
    }

    // An entire parallel batch can exceed a local window before the next
    // compaction. Preserve every call/result pair, user request and small result.
    // Split the remaining space among the larger ones, retaining the tail where
    // test runners print failures. Only the provider-facing copy is shortened.
    if (options.maxToolChars !== undefined) {
        const results: Array<{ index: number; text: string }> = [];
        projected.forEach((message, index) => {
            if (typeof message.content === 'string' && (message.role === 'tool' ||
                (message.role === 'user' && message.content.startsWith('[Tool Results]')))) {
                results.push({ index, text: message.content });
            }
        });
        let remaining = Math.max(0, options.maxToolChars);
        results.sort((a, b) => a.text.length - b.text.length);
        for (const [at, { index, text }] of results.entries()) {
            const share = Math.max(1, Math.floor(remaining / (results.length - at)));
            if (text.length <= share) { remaining -= text.length; continue; }
            const marker = '\n[Middle omitted to fit context. Request a narrower range if needed.]\n';
            const keep = Math.max(0, share - marker.length);
            const tail = Math.floor(keep * 0.4);
            const clipped = keep > 0 ? text.slice(0, keep - tail) + marker + (tail ? text.slice(-tail) : '') : '[Tool Results] …'.slice(0, share);
            if (projected[index] === history[index]) { omittedMessages++; }
            omittedChars += text.length - clipped.length;
            projected[index] = { ...projected[index], content: clipped };
            remaining -= clipped.length;
        }
    }
    return { history: projected, omittedMessages, omittedChars };
}
