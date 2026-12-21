/**
 * What the CLI may approve without asking (/permissions): kinds of action, and the commands that only
 * read. The check is deliberately narrow: a command it does not recognise, or one that could write,
 * run another program or read outside the project, still asks.
 */

/** Kinds of action that can be approved for the session (or saved for the folder) instead of each time. */
export type ApprovalKind = 'edits' | 'read-commands' | 'commands' | 'mcp' | 'browser' | 'web';

export const APPROVAL_KINDS: { kind: ApprovalKind; label: string; hint: string }[] = [
    { kind: 'edits', label: 'File edits', hint: 'write and edit files in this folder' },
    { kind: 'read-commands', label: 'Read-only commands', hint: 'git status, git diff, ls, dir, cat, grep… (never writes)' },
    { kind: 'commands', label: 'All commands', hint: 'any shell command, with your account\'s rights' },
    { kind: 'mcp', label: 'MCP tool calls', hint: 'tools of the connected MCP servers' },
    { kind: 'browser', label: 'Browser actions', hint: 'open pages, click and type' },
    { kind: 'web', label: 'Web pages and searches', hint: 'read a URL, search the web' },
];

export function isApprovalKind(value: string): value is ApprovalKind {
    return APPROVAL_KINDS.some(k => k.kind === value);
}

/**
 * The kind of an approval request, from what the CLI asks. undefined: one that is always asked
 * (starting an MCP server, a project hook).
 */
export function approvalKind(kind: 'write' | 'command', description: string): ApprovalKind | undefined {
    if (kind === 'write') { return 'edits'; }
    const command = /^Run command: ([\s\S]*)$/.exec(description)?.[1];
    if (command !== undefined) { return isReadOnlyCommand(command) ? 'read-commands' : 'commands'; }
    if (/^Run local TypeScript diagnostics/.test(description)) { return 'commands'; }
    if (/^Call MCP tool /.test(description)) { return 'mcp'; }
    if (/^(?:Navigate browser|Click browser|Type text into browser)/.test(description)) { return 'browser'; }
    if (/^(?:Read external webpage|Search the web)/.test(description)) { return 'web'; }
    return undefined;
}

/** Whether a request of this kind is approved by what was allowed (all commands include the read-only ones). */
export function allowedBy(allowed: ReadonlySet<ApprovalKind>, kind: ApprovalKind | undefined): boolean {
    if (!kind) { return false; }
    return allowed.has(kind) || (kind === 'read-commands' && allowed.has('commands'));
}

/** Shell syntax that chains, redirects, substitutes or expands: any of it and the command asks. */
const SHELL_SYNTAX = /[;&|<>`$\n\r^%(){}!]/;

/**
 * Arguments that name secrets: the command asks even if it only reads. Also after `:` and `=`, as in
 * `git show HEAD:.env` or `--file=.env`.
 */
const SENSITIVE_ARGUMENT = /(?:^|[\\/:=])(?:\.env(?:\.|$)|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.git[\\/]config$|id_(?:rsa|dsa|ecdsa|ed25519)|credentials|secrets?\.)|\.(?:pem|key|p12|pfx|kdbx)$/i;
/** Windows programs whose options are /x switches (which are not paths). */
const SWITCH_PROGRAMS = new Set(['dir', 'findstr', 'tree', 'where', 'type', 'ver']);

/** Programs that only print what they are given or what they look at. */
const READERS = new Set(['ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'which', 'where', 'whoami',
    'tree', 'file', 'stat', 'du', 'df', 'diff', 'cmp', 'nl', 'realpath', 'basename', 'dirname', 'readlink', 'uname', 'ver']);
/** Readers that print file contents: with a wildcard they could print a file no one meant to show. */
const CONTENT_READERS = new Set(['cat', 'type', 'head', 'tail', 'nl']);
/**
 * Searches, and the options that make one ask: running another program, reading patterns from a file,
 * or searching every folder (where an ignored file such as .env would be read too).
 */
const SEARCHERS: Record<string, RegExp> = {
    grep: /^(?:-[a-zA-Z]*[rRf]|--recursive|--dereference-recursive|--file)/,
    egrep: /^(?:-[a-zA-Z]*[rRf]|--recursive|--file)/, fgrep: /^(?:-[a-zA-Z]*[rRf]|--recursive|--file)/,
    findstr: /^\/(?:s|f:|g:)/i,
    rg: /^(?:--pre|-z$|--search-zip|--hidden|-\.|--no-ignore|-u+$|--unrestricted|-L$|--follow)/,
    find: /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
};
/** Programs whose version (and only that) can be printed. */
const VERSIONED = new Set(['node', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'py', 'pip', 'pip3', 'go', 'cargo', 'rustc',
    'java', 'javac', 'dotnet', 'ruby', 'php', 'git', 'docker', 'kubectl', 'make', 'cmake', 'gcc', 'clang']);
const VERSION_FLAGS = new Set(['--version', '-v', '-V', 'version', '-version']);

/** git subcommands that only look; some only with the arguments checked below. */
const GIT_READERS = new Set(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'rev-parse', 'describe', 'shortlog',
    'grep', 'cat-file', 'merge-base', 'name-rev', 'rev-list', 'whatchanged', 'count-objects']);
/** git options that write a file, run a program, page the output or read the files git ignores. */
const GIT_UNSAFE_OPTION = /^(?:--output|--ext-diff|--textconv|-O|--open-files-in-pager|--exec|-c$|--config-env|--upload-pack|--receive-pack|--no-exclude-standard)/;
const BRANCH_LISTING = /^(?:-a|-r|-l|-v|-vv|--all|--remotes|--list|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--sort=.*|--color.*|--no-color|--column.*|--points-at)$/;
/** With one of these, `git branch` lists, and its other words are patterns or commits. */
const BRANCH_LIST_MODE = /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/;
const TAG_LISTING = /^(?:-l|--list|-n\d*|-i|--ignore-case|--sort=.*|--contains|--no-contains|--merged|--no-merged|--points-at|--column.*|--no-column|--format=.*|--color.*)$/;

/** Split a command line into words, honouring simple quotes; undefined when the quotes do not close. */
export function commandWords(command: string): string[] | undefined {
    const words: string[] = [];
    let current = '';
    let quote: '"' | "'" | undefined;
    let started = false;
    for (const char of command.trim()) {
        if (quote) {
            if (char === quote) { quote = undefined; } else { current += char; }
            continue;
        }
        if (char === '"' || char === "'") { quote = char; started = true; continue; }
        if (/\s/.test(char)) {
            if (started || current) { words.push(current); current = ''; started = false; }
            continue;
        }
        current += char;
        started = true;
    }
    if (quote) { return undefined; }
    if (started || current) { words.push(current); }
    return words;
}

function gitReadOnly(args: string[]): boolean {
    // Global options before the subcommand: only --no-pager (and -C with a folder in the project).
    while (args.length && args[0].startsWith('-')) {
        if (args[0] === '--no-pager') { args = args.slice(1); continue; }
        if (args[0] === '-C' && args[1] && !args[1].startsWith('-')) { args = args.slice(2); continue; }
        return false;
    }
    const [sub, ...rest] = args;
    if (!sub || rest.some(arg => GIT_UNSAFE_OPTION.test(arg))) { return false; }
    if (GIT_READERS.has(sub)) { return true; }
    switch (sub) {
        // Listing only: every option lists, and names (patterns) only where git reads them as such.
        case 'branch':
            if (rest.some(arg => arg.startsWith('-') && !BRANCH_LISTING.test(arg))) { return false; }
            return rest.every(arg => arg.startsWith('-')) || rest.some(arg => BRANCH_LIST_MODE.test(arg));
        case 'tag':
            if (rest.some(arg => arg.startsWith('-') && !TAG_LISTING.test(arg))) { return false; }
            return !rest.length || rest.some(arg => arg === '-l' || arg === '--list');
        case 'remote': return !rest.length || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'));
        case 'stash': return rest[0] === 'list' || rest[0] === 'show';
        case 'worktree': return rest[0] === 'list';
        case 'reflog': return !rest.length || rest[0] === 'show';
        case 'config': return rest.some(arg => /^(?:--get|--get-all|--get-regexp|--list|-l)$/.test(arg)) &&
            !rest.some(arg => /^(?:--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|-e|--edit)$/.test(arg));
        default: return false;
    }
}

/**
 * True when the command only reads: a known program that looks and prints, with no shell syntax, no
 * option that writes or runs something else, and no argument outside the project or naming a secret.
 */
export function isReadOnlyCommand(command: string): boolean {
    if (!command.trim() || command.length > 500 || SHELL_SYNTAX.test(command)) { return false; }
    const words = commandWords(command);
    if (!words?.length) { return false; }
    const [first, ...args] = words;
    const program = first.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (first.includes('/') || first.includes('\\')) { return false; }   // a program from a path: unknown
    // Nothing outside the project, and no secret, even to read: the words, and the values of --option=value.
    for (const arg of args) {
        if (SENSITIVE_ARGUMENT.test(arg)) { return false; }
        const value = /^--?[\w-]+=(.*)$/.exec(arg)?.[1];
        for (const word of value === undefined ? [arg] : [arg, value]) {
            const cmdSwitch = SWITCH_PROGRAMS.has(program) && /^\/[a-z?]{1,3}$/i.test(word);   // dir /s, findstr /i
            if (/^(?:[a-z]:|[\\/]|~)/i.test(word) && !cmdSwitch) { return false; }
            if (/(?:^|[\\/=:])\.\.(?:[\\/]|$)/.test(word)) { return false; }
        }
    }
    if (program === 'git') { return (args.length === 1 && VERSION_FLAGS.has(args[0])) || gitReadOnly(args); }
    if (VERSIONED.has(program)) { return args.length === 1 && VERSION_FLAGS.has(args[0]); }
    if (READERS.has(program)) {
        // `tail -f` waits, but only reads; `sort -o` would write, so sort is not a reader at all.
        return !(CONTENT_READERS.has(program) && args.some(arg => /[*?]/.test(arg)));
    }
    const unsafe = SEARCHERS[program];
    if (unsafe) { return !args.some(arg => unsafe.test(arg)); }
    return false;
}
