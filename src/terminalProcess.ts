import { ConsoleDecoder } from './consoleDecoder';
import * as cp from 'child_process';

const SAFE_TERMINAL_ENV_KEYS = new Set([
    'PATH', 'HOME', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'TERM',
    'TMP', 'TEMP', 'TMPDIR', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT',
    'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'LANG', 'COLORTERM', 'NO_COLOR',
    'NVM_BIN', 'NVM_DIR', 'VOLTA_HOME', 'PNPM_HOME',
    'GOPATH', 'GOROOT', 'JAVA_HOME', 'PYENV_ROOT', 'VIRTUAL_ENV',
].map(key => key.toLowerCase()));

export function buildTerminalEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) { continue; }
        const normalizedKey = key.toLowerCase();
        if (SAFE_TERMINAL_ENV_KEYS.has(normalizedKey) || normalizedKey.startsWith('lc_')) {
            env[key] = value;
        }
    }
    return env;
}

export interface TerminalProcessOptions {
    command: string;
    cwd?: string;
    timeoutMs: number;
    signal: AbortSignal;
    env?: NodeJS.ProcessEnv;
    onChunk?: (text: string) => void;
    maxCapturedBytes?: number;
    /** Wraps the command in an operating-system sandbox: given the shell, returns the program to start instead. */
    sandbox?: (shell: string, command: string) => { file: string; args: string[] };
}

export interface TerminalProcessResult {
    output: string;
    exitCode: number;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    stopped: boolean;
    error?: string;
    backgroundProcessGroup?: number;
}

const TAIL_CHARS = 16_000;

/**
 * Shortens command output for the model, keeping its start and (mostly) its end: test
 * runners and builds print failures and the summary last.
 */
export function clipTerminalOutput(output: string, maxChars = 4000): string {
    if (output.length <= maxChars) { return output; }
    const head = Math.floor(maxChars / 4);
    // Preserve the first diagnostic buried in a long build/test log. In
    // particular, a test runner's final totals alone rarely locate the bug.
    const middle = output.slice(head, output.length - (maxChars - head));
    const failure = maxChars >= 1000 ? /^(?:[ \t]*(?:not ok\b|FAIL\b|FAILED\b|[✖×❌]|AssertionError|Traceback \(most recent call last\)|error(?:\[|:))|.{0,220}: error (?:TS\d+|[A-Z]+\d+):)/im.exec(middle) : null;
    const excerpt = failure ? middle.slice(failure.index, failure.index + Math.floor(maxChars / 4)) : '';
    const tailLength = maxChars - head - excerpt.length;
    const omitted = (output.length - maxChars).toLocaleString('en-US');
    return `${output.slice(0, head)}\n… (${omitted} characters omitted) …\n${excerpt ? excerpt + '\n…\n' : ''}${output.slice(-tailLength)}`;
}

export function processGroupAlive(pgid: number): boolean {
    if (process.platform === 'win32') { return false; }
    try {
        process.kill(-pgid, 0);
        return true;
    } catch {
        return false;
    }
}

export function killProcessGroup(pgid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
    if (process.platform === 'win32') { return; }
    try { process.kill(-pgid, signal); } catch { /* already exited */ }
}

export function killWindowsTree(pid: number, force: boolean): void {
    const args = ['/PID', String(pid), '/T'];
    if (force) { args.push('/F'); }
    try {
        const killer = cp.spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
        killer.unref();
    } catch { /* process already exited or taskkill unavailable */ }
}

export function runTerminalProcess(options: TerminalProcessOptions): Promise<TerminalProcessResult> {
    const {
        command,
        cwd,
        timeoutMs,
        signal,
        env = buildTerminalEnvironment(),
        onChunk,
        maxCapturedBytes = 1024 * 1024,
        sandbox,
    } = options;

    return new Promise<TerminalProcessResult>((resolve) => {
        const shell = process.platform === 'win32'
            ? (process.env.ComSpec || 'cmd.exe')
            : (process.env.SHELL || '/bin/sh');
        const useProcessGroup = process.platform !== 'win32';

        // Let Node construct the platform-specific shell invocation. In particular,
        // this avoids cmd.exe /s /c double-quoting bugs for commands that themselves
        // contain quotes (for example node -e "...").
        // In a sandbox the wrapper is the program, and it starts the shell itself
        const wrapped = sandbox && process.platform !== 'win32' ? sandbox(process.env.SHELL && /\/(?:ba|z|da)?sh$/.test(process.env.SHELL) ? process.env.SHELL : '/bin/sh', command) : undefined;
        const child = cp.spawn(wrapped ? wrapped.file : command, wrapped ? wrapped.args : [], {
            cwd,
            env,
            shell: wrapped ? false : shell,
            detached: useProcessGroup,
            windowsHide: true,
            // No input: a command that prompts (npx install, npm init…) gets end-of-input and
            // fails at once instead of waiting for an answer until the timeout
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        let timedOut = false;
        let settled = false;
        let capturedBytes = 0;
        const outputChunks: string[] = [];
        // Past the capture limit only the end is kept: that is where failures and summaries are
        let tail = '';
        let overflowed = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;
        let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

        const killTree = (force: boolean): void => {
            if (!child.pid) { return; }
            if (process.platform === 'win32') {
                killWindowsTree(child.pid, force);
            } else {
                try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already exited */ }
            }
        };

        const settle = (code: number | null, exitSignal: NodeJS.Signals | null, error?: string): void => {
            if (settled) { return; }
            settled = true;
            clearTimeout(timeoutTimer);
            clearTimeout(killTimer);
            clearTimeout(forceSettleTimer);
            clearTimeout(exitGraceTimer);
            signal.removeEventListener('abort', onAbort);
            child.stdout?.destroy();
            child.stderr?.destroy();

            const stopped = signal.aborted;
            const exitCode = code ?? (exitSignal ? 1 : error ? 1 : 0);
            const backgroundProcessGroup = useProcessGroup && child.pid && processGroupAlive(child.pid)
                ? child.pid
                : undefined;

            resolve({
                output: outputChunks.join('') + (overflowed ? `\n… (output beyond ${maxCapturedBytes.toLocaleString('en-US')} bytes omitted; its end follows) …\n${tail}` : ''),
                exitCode,
                signal: exitSignal,
                timedOut,
                stopped,
                error,
                backgroundProcessGroup,
            });
        };

        const terminate = (): void => {
            // Windows has no POSIX-style graceful process-group signal; taskkill /F
            // is the reliable way to stop the shell and descendants as one tree.
            killTree(process.platform === 'win32');
            killTimer = setTimeout(() => killTree(true), 3_000);
            // If descendants keep stdio open or the platform never reports close,
            // settle anyway after the forced-kill window.
            forceSettleTimer = setTimeout(() => settle(null, 'SIGKILL'), 5_000);
        };

        const timeoutTimer = setTimeout(() => {
            timedOut = true;
            terminate();
        }, Math.max(1, timeoutMs));

        const onAbort = (): void => terminate();
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) { terminate(); }

        const onData = (text: string): void => {
            onChunk?.(text);
            if (capturedBytes >= maxCapturedBytes) {
                overflowed = true;
                tail = (tail + text).slice(-TAIL_CHARS);
                return;
            }
            const remaining = maxCapturedBytes - capturedBytes;
            const kept = Buffer.byteLength(text) <= remaining
                ? text
                : Buffer.from(text).subarray(0, remaining).toString('utf8');
            capturedBytes += Buffer.byteLength(kept);
            outputChunks.push(kept);
            if (kept !== text) { overflowed = true; tail = text.slice(kept.length).slice(-TAIL_CHARS); }
        };

        // Decoded per stream so a character split across chunks is not corrupted.
        // On Windows, output that is not UTF-8 is read in the console's OEM code page (cmd.exe, dir…).
        for (const stream of [child.stdout, child.stderr]) {
            if (!stream) { continue; }
            if (process.platform === 'win32') {
                const decoder = new ConsoleDecoder();
                stream.on('data', (chunk: Buffer) => { const text = decoder.write(chunk); if (text) { onData(text); } });
                stream.on('end', () => { const text = decoder.end(); if (text) { onData(text); } });
            } else {
                stream.setEncoding('utf8');
                stream.on('data', onData);
            }
        }

        // 'close' can wait forever when a descendant inherits the pipes. Once the
        // shell exits, give trailing output one second, then settle independently.
        child.on('exit', (code, exitSignal) => {
            exitGraceTimer = setTimeout(() => settle(code, exitSignal), 1_000);
        });
        child.on('close', (code, exitSignal) => settle(code, exitSignal));
        child.on('error', (err) => settle(null, null, err.message));
    });
}
