/** Renders standalone agent events as a modern terminal transcript. */
import type { FileDiff, StandaloneEvent } from '../agent';
import { Paint, SYMBOLS, displayWidth, hyperlink, sanitize, stripAnsi, truncate, terminalWidth } from './ansi';

/** Tools whose argument is a path in the workspace (shown as a link to the file). */
export const PATH_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'list_directory']);

/** A task list in one line: how far it is, and what is being done (or comes next). */
export function todoSummary(items: { status: string; text: string }[]): string {
    const done = items.filter(i => i.status === 'done').length;
    const now = items.find(i => i.status === 'active') ?? items.find(i => i.status === 'pending');
    const failed = items.filter(i => i.status === 'failed').length;
    return `${done}/${items.length} done${failed ? ` · ${failed} failed` : ''}${now ? ` · ${now.status === 'active' ? 'now' : 'next'}: ${now.text.replace(/\s+/g, ' ').trim()}` : ''}`;
}

/** Spinner labels for the agent's own steps, sent as thinking events. */
const STATUS_LABELS: Record<string, string> = {
    Compacting: 'Compacting the conversation',
    Verifying: 'Checking the changes',
    Reviewing: 'Reviewing the change',
    Continuing: 'Continuing the cut-off reply',
};
/** Characters of the model's thinking shown on the spinner line: it stays within 80 columns. */
const THOUGHT_CHARS = 40;
import { MarkdownStream, wrap } from './markdown';

interface Out { write(text: string): unknown; isTTY?: boolean; columns?: number }

/**
 * Holds output back while the user types a message mid-turn, so streamed text and tool lines
 * never land in the middle of what they are typing; released in order afterwards.
 */
class OutputGate {
    held = false;
    private readonly queue: { target: Out; text: string }[] = [];

    wrap(target: Out): Out {
        return {
            write: (text: string) => {
                if (this.held) { this.queue.push({ target, text: String(text) }); return true; }
                return target.write(text);
            },
            get isTTY() { return target.isTTY; },
            get columns() { return target.columns; },
        };
    }

    flush(): void {
        for (const { target, text } of this.queue.splice(0)) { target.write(text); }
    }
}

export class Spinner {
    private timer: NodeJS.Timeout | undefined;
    private frame = 0;
    private started = 0;
    private label = '';
    detail = '';
    /** Shown after the timer, e.g. what the user can do while waiting. */
    hint = 'ctrl+c to interrupt';
    /** Asked to run while output was held: started when it is released. */
    deferred = false;
    /** When set, the spinner line is handed here (e.g. the pinned input footer) instead of written. */
    sink: ((line: string | undefined) => void) | undefined;

    constructor(private readonly out: Out, private readonly paint: Paint, private readonly held: () => boolean = () => false) { }

    get active(): boolean { return !!this.timer; }

    start(label: string): void {
        this.label = label;
        if (!this.out.isTTY) { return; }
        if (this.held()) { this.deferred = true; return; }
        if (!this.timer) {
            this.started = Date.now();
            if (!this.sink) { this.out.write('\x1b[?25l'); }
            this.timer = setInterval(() => this.draw(), 80);
            this.timer.unref?.();
        }
        this.draw();
    }

    /** Start again if a start was asked for while output was held. */
    resume(): void {
        if (!this.deferred) { return; }
        this.deferred = false;
        this.start(this.label);
    }

    setLabel(label: string): void { this.label = label; }

    private draw(): void {
        if (this.held()) { return; }
        const p = this.paint;
        const frames = SYMBOLS.spinner;
        const glyph = p.accent(frames[this.frame++ % frames.length]);
        const seconds = ((Date.now() - this.started) / 1000).toFixed(1) + 's';
        const meta = p.gray(`(${seconds}${this.detail ? ' · ' + this.detail : ''} · ${this.hint})`);
        const line = `${glyph} ${p.bold(this.label)}… ${meta}`;
        // With the pinned input box, the spinner line is drawn there instead.
        if (this.sink) { this.sink(line); return; }
        // One line that fits: a wrapped line would not be cleared by the next frame (widths ignore colour codes)
        this.out.write('\r\x1b[2K' + truncate(line, terminalWidth(this.out) - 1));
    }

    stop(): void {
        this.deferred = false;
        if (!this.timer) { return; }
        clearInterval(this.timer);
        this.timer = undefined;
        if (this.sink) { this.sink(undefined); return; }
        this.out.write('\r\x1b[2K\x1b[?25h');
    }
}

const TOOL_LABELS: Record<string, string> = {
    read_file: 'Read', list_directory: 'List', find_files: 'Find', search_files: 'Search', search_code: 'Search code',
    write_file: 'Write', edit_file: 'Update', run_terminal: 'Bash', get_diagnostics: 'Diagnostics', lsp_symbol: 'Symbols', lsp: 'LSP', desktop: 'Desktop', app: 'App', browser_expect: 'Check',
    update_todo: 'Plan', remember: 'Remember', delegate: 'Task', team: 'Team', fetch_url: 'Fetch', web_search: 'Web search', mcp_call: 'MCP',
    browser_navigate: 'Browser', browser_click: 'Click', browser_type: 'Type', browser_get_text: 'Page text',
    browser_screenshot: 'Screenshot', browser_close: 'Close browser',
};

export function toolLabel(tool: string): string {
    return TOOL_LABELS[tool] ?? tool.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
}

/** One-line human summary of a tool result. */
export function summarizeResult(tool: string, text: string, ok: boolean): { summary: string; preview: string[]; quiet?: boolean } {
    const clean = sanitize(text);
    const lines = clean.split('\n');
    if (!ok) {
        if (tool === 'run_terminal' || tool === 'get_diagnostics') {
            const ended = /^Exit code: (\S+)(?: \((timed out|stopped)\))?/.exec(clean);
            const where = /^Exit code: \S+.*\(sandboxed\)/.test(clean) ? ' · in the sandbox' : '';
            const body = lines.filter(l => l.trim() && !/^Exit code:/.test(l));
            // Stopped by the person: not a failure of the command.
            if (ended?.[2] === 'stopped') { return { summary: 'Stopped', preview: body.slice(-6), quiet: true }; }
            return { summary: (ended?.[2] ? 'Stopped at the time limit (codico config set commandTimeout <seconds>)' : ended ? `Exited with code ${ended[1]}` : lines[0]) + where, preview: body.slice(-6) };
        }
        // Looking for a file that is not there is ordinary exploring, not a failure: say it plainly.
        if (/ENOENT|no such file or directory|cannot find the (?:file|path)/i.test(clean)) { return { summary: 'Not found', preview: [], quiet: true }; }
        if (/Ignored workspace path/.test(clean)) { return { summary: 'Skipped: excluded by .codicoignore', preview: [], quiet: true }; }
        if (/Protected path/.test(clean)) { return { summary: 'Skipped: protected file (.git, .env…)', preview: [], quiet: true }; }
        return { summary: lines[0].replace(/^(?:Tool error:|\[team \w+\] ERROR:)\s*/, '').slice(0, 300), preview: [] };
    }
    switch (tool) {
        case 'read_file': {
            const m = /lines (\d+)[–-](\d+) of (\d+)/.exec(lines[0]);
            return { summary: m ? `Read ${Number(m[2]) - Number(m[1]) + 1} lines` + (m[3] !== m[2] || m[1] !== '1' ? ` (${m[1]}-${m[2]} of ${m[3]})` : '') : 'Read file', preview: [] };
        }
        case 'list_directory': case 'find_files': {
            // "No files found" is a sentence, not a match.
            if (/^(No files found|No matches|Empty directory)/i.test(lines[0].trim())) { return { summary: tool === 'find_files' ? 'No matches' : 'Empty', preview: [] }; }
            const n = lines.filter(l => l.trim()).length;
            return { summary: `${n} ${tool === 'find_files' ? 'match' + (n === 1 ? '' : 'es') : 'entr' + (n === 1 ? 'y' : 'ies')}`, preview: [] };
        }
        case 'search_files': case 'search_code': {
            const hits = lines.filter(l => /:\d+[:\s-]/.test(l)).length;
            return { summary: hits ? `${hits} result${hits === 1 ? '' : 's'}` : truncate(lines[0], 120), preview: [] };
        }
        case 'run_terminal': case 'get_diagnostics': {
            const body = lines.filter(l => l.trim() && !/^Exit code:/.test(l));
            const where = /^Exit code: \S+.*\(sandboxed\)/.test(lines[0]) ? ' · in the sandbox' : '';
            return { summary: (body.length ? `${body.length} line${body.length === 1 ? '' : 's'} of output` : 'Completed with no output') + where, preview: body.slice(-4) };
        }
        case 'lsp': {
            // "Definition of x:" and its place; "3 places with x:" and the first of them.
            const first = (lines[0] ?? '').replace(/^\[lsp\] /, '').replace(/:$/, '');
            return { summary: truncate(first, 160) || 'Done', preview: lines.slice(1, 4).filter(l => l.trim()) };
        }
        case 'browser_navigate': case 'browser_click': case 'browser_type': case 'browser_get_text': {
            // The page's own words are wrapped as untrusted: the summary is what happened, then its dialogs and errors.
            const said = lines.filter(l => l.trim() && !/^<\/?untrusted_content\b/.test(l.trim()));
            const notes = said.filter(l => /^(?:Dialogs|Errors on the page)/.test(l));
            const first = tool === 'browser_navigate' ? (said.find(l => !notes.includes(l)) ?? 'Opened') : (said[0] ?? 'Done');
            return { summary: truncate(first, 160), preview: notes.map(l => truncate(l, 200)) };
        }
        case 'app': case 'browser_expect': {
            const first = (lines[0] ?? '').replace(/^\[(?:app \w+|browser_expect)(?:: [^\]]*)?\] /, '');
            return { summary: truncate(first || 'Done', 160), preview: lines.slice(1).filter(l => /^Errors on this page/.test(l)).map(l => truncate(l, 200)) };
        }
        case 'team': return { summary: truncate((lines[0] ?? '').replace(/^\[team \w+\] /, '').replace(/ (?:Start the other|Wait for it to|When the other)[\s\S]*$/, ''), 160) || 'Done', preview: [] };
        default:
            return { summary: truncate(lines.find(l => l.trim()) ?? 'Done', 160), preview: [] };
    }
}

/** Color a unified-style diff produced by computeLineDiff (and tolerate plain text). */
export function colorDiff(text: string, paint: Paint, maxLines = 60): string {
    const lines = sanitize(text).split('\n');
    const shown = lines.slice(0, maxLines).map(line => {
        if (line.startsWith('@@')) { return paint.cyan(line); }
        if (line.startsWith('+')) { return paint.green(line); }
        if (line.startsWith('-')) { return paint.red(line); }
        return paint.gray(line);
    });
    if (lines.length > maxLines) { shown.push(paint.gray(`… ${lines.length - maxLines} more lines`)); }
    return shown.map(l => '    ' + l).join('\n');
}

export interface TurnStats { tools: number; failed: number; promptTokens: number; completionTokens: number; started: number; costUsd?: number }

export function formatTokens(n: number): string {
    return n >= 1_000_000 ? (n / 1_000_000).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}

/** Characters of a running command's output kept to show its end. */
const LIVE_CHARS = 6000;

export class TranscriptRenderer {
    readonly spinner: Spinner;
    /** What the running command has printed so far (its end). */
    private live = '';
    /** The live output is drawn above the input box (liveTail); otherwise the spinner line names its last line. */
    liveRows = false;
    /** A menu offers the answers of a question right after the turn: the transcript shows the question only. */
    questionInMenu: () => boolean = () => false;
    private markdown: MarkdownStream | undefined;
    private streamed = false;
    /** The end of what the model is thinking in the current request, for the spinner line. */
    private thought = '';
    /** Argument of the running tool call, to name the file in a short result. */
    private toolArg = '';
    /** The last tool call started: a result for another one (tools run together) names its tool. */
    private lastStarted: string | undefined;
    private verification?: 'passed' | 'failed' | 'unverified';
    /** The key that opens results in full (in a chat): shortened ones name it. */
    expandKey: () => string = () => '';
    /** The next file change was just shown on an approval card: its result line skips the diff. */
    diffShown = false;
    /** The task list is pinned above the input box: the transcript shows it in full once, then one line per update. */
    compactTodos = false;
    private todoShown = false;
    /** A link for a workspace path (clickable in terminals that support links), or undefined for plain text. */
    link: ((file: string) => string | undefined) | undefined;
    turn: TurnStats = { tools: 0, failed: 0, promptTokens: 0, completionTokens: 0, started: Date.now() };
    readonly totals = { promptTokens: 0, completionTokens: 0, turns: 0 };

    private readonly gate = new OutputGate();
    private readonly out: Out;
    private readonly err: Out;

    constructor(out: Out, err: Out, private readonly paint: Paint,
        private readonly toolNames: ReadonlySet<string>, public verbose = false) {
        this.out = this.gate.wrap(out);
        this.err = this.gate.wrap(err);
        this.spinner = new Spinner(this.err, paint, () => this.gate.held);
    }

    /** Pause all output (the user is typing a message); it is kept and printed on release. */
    hold(): void {
        if (this.gate.held) { return; }
        const spinning = this.spinner.active;
        this.spinner.stop();
        this.gate.held = true;
        if (spinning) { this.spinner.deferred = true; }
    }

    /** Print what was held back, in order, and carry on. */
    release(): void {
        if (!this.gate.held) { return; }
        this.gate.held = false;
        this.gate.flush();
        this.spinner.resume();
    }

    get holding(): boolean { return this.gate.held; }

    beginTurn(): void {
        this.verification = undefined;
        this.todoShown = false;
        this.turn = { tools: 0, failed: 0, promptTokens: 0, completionTokens: 0, started: Date.now() };
        this.streamed = false;
        this.spinner.detail = '';
        this.spinner.start('Thinking');
    }

    private stream(): MarkdownStream {
        if (!this.markdown) {
            this.markdown = new MarkdownStream(this.paint, () => terminalWidth(this.out), text => this.out.write(text), this.toolNames, () => !this.questionInMenu());
        }
        return this.markdown;
    }

    private closeStream(): void {
        if (this.markdown) {
            this.markdown.end();
            if (this.markdown.wrote && !this.markdown.endsBlank) { this.out.write('\n'); }
            this.markdown = undefined;
        }
    }

    /** "Thinking: <the last words of the model's thinking>", from the thinking text streamed so far. */
    private thinkingLabel(text: string): string {
        this.thought = (this.thought + text).slice(-400);
        const line = sanitize(this.thought).split(/\n/).map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean).pop() ?? '';
        if (!line) { return 'Thinking'; }
        return 'Thinking: ' + (line.length > THOUGHT_CHARS ? '…' + line.slice(-(THOUGHT_CHARS - 1)).trimStart() : line);
    }

    /** The last lines the running command printed, at most `rows` of them. */
    liveTail(rows: number, width: number): string[] {
        if (!this.live || rows < 1) { return []; }
        // A line drawn over itself (a progress bar) counts as it is now.
        const lines = this.live.split('\n').map(line => sanitize(line.replace(/\r+$/, '').replace(/^[^\n]*\r/, '')).trimEnd()).filter(Boolean);
        return lines.slice(-rows).map(line => '     ' + this.paint.gray(truncate(line.replace(/\t/g, '  '), width - 6)));
    }

    handle(event: StandaloneEvent): void {
        const p = this.paint;
        switch (event.type) {
            case 'toolOutput': {
                this.live = (this.live + (event.text ?? '')).slice(-LIVE_CHARS);
                const last = this.liveRows ? undefined : this.liveTail(1, 60)[0];
                if (last) { this.spinner.setLabel(`Running: ${stripAnsi(last).trim()}`); }
                break;
            }
            case 'thinking':
                this.spinner.setLabel(STATUS_LABELS[event.text ?? ''] ?? this.thinkingLabel(event.text ?? ''));
                break;
            case 'verification':
                this.verification = event.report?.status;
                if (!event.ok) { break; } // A limitation is already part of the final answer.
                this.spinner.stop();
                this.err.write('  ' + p.gray(sanitize(event.text ?? '')) + '\n');
                break;
            case 'steered': {
                const active = this.spinner.active;
                this.spinner.stop();
                this.closeStream();
                const raw = sanitize(event.text ?? '');
                const command = /^\[The user ran a shell command in the workspace: (.*)\]/.exec(raw)?.[1];
                const text = raw.replace(/\s+/g, ' ').trim();
                this.err.write(command
                    ? `  ${p.accent('↳')} ${p.gray('Codico read the output of')} ${truncate(command, terminalWidth(this.err) - 32)}\n`
                    : `  ${p.accent('↳')} ${p.gray('Codico read your message:')} ${truncate(text, terminalWidth(this.err) - 32)}\n`);
                if (active) { this.spinner.start('Thinking'); }
                break;
            }
            case 'compacted': {
                const active = this.spinner.active;
                this.spinner.stop();
                this.closeStream();
                const color = event.ok === false ? p.yellow : p.gray;
                this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${color(sanitize(event.text ?? 'Compacted the conversation'))}\n`);
                if (active) { this.spinner.start('Thinking'); }
                break;
            }
            case 'model': {
                const active = this.spinner.active;
                this.spinner.stop();
                this.closeStream();
                this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${p.yellow(`${sanitize(event.argument ?? '')} is ${sanitize(event.tool ?? 'failing')}:`)} ${p.gray('going on with')} ${p.bold(sanitize(event.text ?? ''))}${p.gray(' for this request')}\n`);
                if (active) { this.spinner.start('Thinking'); }
                break;
            }
            case 'review': {
                // What the reviewer found in the change: Codico fixes it next, or it is what is left.
                this.spinner.stop();
                this.closeStream();
                const findings = event.findings ?? [];
                const width = terminalWidth(this.err);
                this.err.write(`${p.accent(SYMBOLS.dot)} ${p.bold('Review')}${event.argument ? p.gray('(') + sanitize(event.argument) + p.gray(')') : ''}\n`);
                const summary = event.ok === false ? p.yellow(sanitize(event.text ?? 'The review could not be done'))
                    : !findings.length ? p.green('No problems found')
                    : p.yellow(`${findings.length} problem${findings.length === 1 ? '' : 's'}`) + p.gray(event.final ? ' left' : findings.length === 1 ? ' · Codico fixes it' : ' · Codico fixes them');
                this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${summary}\n`);
                for (const item of findings) { this.err.write('     ' + p.gray(truncate(sanitize(item).replace(/\s+/g, ' '), width - 8)) + '\n'); }
                if (findings.length && !event.final) { this.spinner.start('Working'); }
                break;
            }
            case 'rule': {
                // A rule for some files now applies: say which, and the file that brought it in.
                const active = this.spinner.active;
                this.spinner.stop();
                this.closeStream();
                const file = event.argument ? sanitize(event.argument) : '';
                this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${p.gray('Rule applied: ')}${sanitize(event.text ?? '')}${file ? p.gray(` (for ${file})`) : ''}\n`);
                if (active) { this.spinner.start('Thinking'); }
                break;
            }
            case 'delta': {
                if (!event.text) { break; }
                this.thought = '';
                this.spinner.stop();
                if (!this.markdown) { this.out.write('\n'); }
                this.stream().push(event.text);
                this.streamed = true;
                break;
            }
            case 'text': {
                this.spinner.stop();
                if (!this.streamed && event.text) {
                    this.out.write('\n');
                    this.stream().push(event.text);
                }
                this.closeStream();
                this.streamed = false;
                break;
            }
            case 'toolStart': {
                this.thought = '';
                this.spinner.stop();
                this.closeStream();
                this.streamed = false;
                this.turn.tools++;
                this.live = '';
                const arg = sanitize(event.text ?? '').replace(/\s+/g, ' ').trim();
                this.toolArg = arg;
                this.lastStarted = event.callId;
                const label = p.bold(toolLabel(event.tool ?? 'tool'));
                const width = terminalWidth(this.err);
                const shownArg = truncate(arg, width - 20);
                const linked = arg && PATH_TOOLS.has(event.tool ?? '') ? hyperlink(shownArg, this.link?.(arg)) : shownArg;
                this.err.write(`${p.accent(SYMBOLS.dot)} ${label}${arg ? p.gray('(') + linked + p.gray(')') : ''}\n`);
                this.spinner.start(event.tool === 'run_terminal' ? 'Running' : event.tool === 'delegate' ? 'Delegating' : event.tool === 'team' && /^wait/.test(event.text ?? '') ? 'Waiting for the agents' : 'Working');
                break;
            }
            case 'toolResult': {
                this.spinner.stop();
                this.live = '';
                if (event.items) {
                    // Pinned above the input box: after the first full list, one line per update.
                    if (this.compactTodos && this.todoShown) {
                        this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${p.gray(truncate(sanitize(todoSummary(event.items)), terminalWidth(this.err) - 8))}\n`);
                        this.spinner.start('Thinking');
                        break;
                    }
                    this.todoShown = true;
                    const markers = { active: '→', done: '✓', pending: '○', failed: '✗' };
                    for (const item of event.items) {
                        const color = item.status === 'active' ? p.accent : item.status === 'failed' ? p.red : item.status === 'done' ? p.green : p.gray;
                        this.err.write('    ' + color(markers[item.status] + ' ' + truncate(sanitize(item.text).replace(/\s+/g, ' '), terminalWidth(this.err) - 8)) + '\n');
                    }
                    this.spinner.start('Thinking');
                    break;
                }
                const ok = event.ok !== false;
                const named = event.argument ? sanitize(event.argument).replace(/\s+/g, ' ').trim() : this.toolArg;
                if (ok && event.diff) {
                    this.showDiff(event.diff, named, event.problems);
                    this.spinner.start('Thinking');
                    break;
                }
                const { summary, preview, quiet } = summarizeResult(event.tool ?? '', event.text ?? '', ok);
                // A missing or skipped file is part of exploring: shown calmly and not counted as a failure.
                if (!ok && !quiet) { this.turn.failed++; }
                const denied = /^Denied:/.test(event.text ?? '');
                const color = ok || quiet ? p.gray : denied ? p.yellow : p.red;
                const notFound = summary === 'Not found' && named ? `Not found: ${named}` : summary;
                const shown = event.callId && this.lastStarted && event.callId !== this.lastStarted
                    ? `${toolLabel(event.tool ?? 'tool')}${named ? `(${truncate(named, 40)})` : ''}: ${notFound}` : notFound;
                const extra = this.verbose ? sanitize(event.text ?? '').split('\n').slice(0, 40) : preview;
                const bodyLines = sanitize(event.text ?? '').split('\n').filter(line => line.trim() && !/^Exit code:/.test(line)).length;
                const more = this.expandKey() && preview.length > 0 && bodyLines > extra.length ? p.gray(` · ${this.expandKey()} shows all`) : '';
                this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${color(truncate(shown, terminalWidth(this.err) - 8 - displayWidth(more)))}${more}\n`);
                for (const line of extra) { this.err.write('     ' + p.gray(truncate(line, terminalWidth(this.err) - 8)) + '\n'); }
                this.spinner.start('Thinking');
                break;
            }
            case 'usage':
                this.turn.promptTokens += event.promptTokens ?? 0;
                this.turn.completionTokens += event.completionTokens ?? 0;
                if (event.costUsd) { this.turn.costUsd = (this.turn.costUsd ?? 0) + event.costUsd; }
                this.spinner.detail = `${SYMBOLS.arrow} ${formatTokens(this.turn.promptTokens + this.turn.completionTokens)} tokens`;
                break;
        }
    }

    /** A file change: counts on the result line, then the first changed lines (all of them in verbose mode). */
    private showDiff(diff: FileDiff, file: string, problems?: { errors: number; warnings: number }): void {
        const p = this.paint;
        const width = terminalWidth(this.err);
        const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
        const name = hyperlink(file, this.link?.(file));
        const summary = diff.created ? `Created ${name} ${p.gray('·')} ${p.green(plural(diff.added, 'line'))}`
            : !diff.added && !diff.removed ? `No changes to ${name}`
            : `Updated ${name} ${p.gray('·')} ${p.green('+' + diff.added)} ${p.red('−' + diff.removed)}`;
        // The errors the language server sees in the file now (Codico corrects them in its next steps).
        const errors = problems?.errors ? ` ${p.gray('·')} ${p.red(plural(problems.errors, 'error'))}` : '';
        this.err.write(`  ${p.gray(SYMBOLS.branch)}  ${p.gray(summary)}${errors}\n`);
        // The approval card has just shown this diff in full.
        if (this.diffShown) { this.diffShown = false; return; }
        const lines = diff.text ? sanitize(diff.text).split('\n') : [];
        const limit = this.verbose ? 80 : diff.created ? 6 : 10;
        for (const line of lines.slice(0, limit)) {
            const color = line.startsWith('@@') ? p.cyan : line.startsWith('+') ? p.green : line.startsWith('-') ? p.red : p.gray;
            this.err.write('     ' + color(truncate(line, width - 8)) + '\n');
        }
        const hidden = Math.max(diff.lines ?? 0, lines.length) - Math.min(limit, lines.length);
        if (hidden > 0) { this.err.write('     ' + p.gray(`… ${plural(hidden, 'more line')}${this.expandKey() ? ` · ${this.expandKey()} shows all` : ''}`) + '\n'); }
    }

    /** `asks`: the reply ends with a question to the person. */
    endTurn(outcome: 'done' | 'stopped' | 'failed', message?: string, hint?: string, asks = false): void {
        this.spinner.stop();
        this.closeStream();
        this.totals.promptTokens += this.turn.promptTokens;
        this.totals.completionTokens += this.turn.completionTokens;
        this.totals.turns++;
        const p = this.paint;
        const seconds = ((Date.now() - this.turn.started) / 1000).toFixed(1);
        const parts = [`${seconds}s`];
        if (this.turn.tools) { parts.push(`${this.turn.tools} tool${this.turn.tools === 1 ? '' : 's'}${this.turn.failed ? ` (${this.turn.failed} failed)` : ''}`); }
        if (this.turn.promptTokens || this.turn.completionTokens) {
            parts.push(`${formatTokens(this.turn.promptTokens)} in · ${formatTokens(this.turn.completionTokens)} out`);
        }
        if (this.turn.costUsd) { parts.push(`$${this.turn.costUsd < 0.01 ? this.turn.costUsd.toFixed(4) : this.turn.costUsd.toFixed(2)}`); }
        if (outcome === 'failed' && message) {
            this.err.write(`\n${p.red(SYMBOLS.cross)} ${p.bold(sanitize(message))}\n`);
            if (hint) { for (const line of wrap(sanitize(hint), terminalWidth(this.err) - 3)) { this.err.write(`  ${p.gray(line)}\n`); } }
            if (this.turn.tools || this.turn.promptTokens) { this.err.write(p.gray(`  ${parts.join(' · ')}`) + '\n'); }
            return;
        }
        const head = outcome === 'done' && asks ? p.accent('? Waiting for your answer')
            : outcome === 'done' && this.verification === 'failed' ? p.red(SYMBOLS.cross + ' Checks failed')
            : outcome === 'done' && this.verification === 'unverified' ? p.yellow('Changes unverified')
            : outcome === 'done' ? p.green(SYMBOLS.check + ' Done') : outcome === 'stopped' ? p.yellow('■ Interrupted') : p.red(SYMBOLS.cross + ' Failed');
        this.err.write(`${head} ${p.gray('· ' + parts.join(' · '))}\n`);
    }
}
