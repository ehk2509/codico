/** What every `codico <command>` needs: where to work, how to print, and the shared option values. */
import type { Paint } from '../tui/ansi';

export interface CommandContext {
    cwd: string;
    json: boolean;
    /** Colors for stdout. */
    p: Paint;
    out: NodeJS.WriteStream;
    err: NodeJS.WriteStream;
    ollamaUrl: string;
    /** A person is at the terminal (stdin and stdout are TTYs). */
    interactive: boolean;
}

/** "5 min ago", "3 h ago", "2 d ago". */
export function timeAgo(iso: string, now = Date.now()): string {
    const age = now - Date.parse(iso);
    return age < 3600_000 ? `${Math.max(1, Math.round(age / 60_000))} min ago` : age < 86400_000 ? `${Math.round(age / 3600_000)} h ago` : `${Math.round(age / 86400_000)} d ago`;
}

/** Pull `--name value` (or a bare `--flag`) out of an argument list; returns the rest. */
export function takeOption(args: string[], name: string, hasValue: true): [string | undefined, string[]];
export function takeOption(args: string[], name: string, hasValue: false): [boolean, string[]];
export function takeOption(args: string[], name: string, hasValue: boolean): [string | boolean | undefined, string[]] {
    const rest = [...args];
    const at = rest.indexOf(name);
    if (at < 0) { return [hasValue ? undefined : false, rest]; }
    if (!hasValue) { rest.splice(at, 1); return [true, rest]; }
    const value = rest[at + 1];
    if (value === undefined || value.startsWith('--')) { throw new Error(`${name} needs a value`); }
    rest.splice(at, 2);
    return [value, rest];
}
