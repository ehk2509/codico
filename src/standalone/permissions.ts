/**
 * What the CLI may approve without asking (/permissions): kinds of action, and the commands that only
 * read. The check lists what is known to only look, programs and options alike, and asks about
 * everything else: a list of what is dangerous always misses one more spelling of it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CompiledRule, compileIgnoreRules, ignoredByRules } from '../ignorePattern';

/** Kinds of action that can be approved for the session (or saved for the folder) instead of each time. */
export type ApprovalKind = 'edits' | 'read-commands' | 'commands' | 'mcp' | 'browser' | 'web' | 'desktop';

export const APPROVAL_KINDS: { kind: ApprovalKind; label: string; hint: string }[] = [
    { kind: 'edits', label: 'File edits', hint: 'write and edit files in this folder' },
    { kind: 'read-commands', label: 'Read-only commands', hint: 'git status, git diff, ls, dir, cat, grep… (never writes)' },
    { kind: 'commands', label: 'All commands', hint: 'any shell command, with your account\'s rights' },
    { kind: 'mcp', label: 'MCP tool calls', hint: 'tools of the connected MCP servers' },
    { kind: 'browser', label: 'Browser actions', hint: 'open pages, click and type' },
    { kind: 'desktop', label: 'Desktop actions', hint: 'read other windows, click and type in them' },
    { kind: 'web', label: 'Web pages and searches', hint: 'read a URL, search the web' },
];

export function isApprovalKind(value: string): value is ApprovalKind {
    return APPROVAL_KINDS.some(k => k.kind === value);
}

/**
 * The kind of an approval request, from what the CLI asks. undefined: one that is always asked
 * (starting an MCP server, a project hook). `cwd`: the folder commands run in, to check the files they name.
 */
export function approvalKind(kind: 'write' | 'command', description: string, cwd?: string): ApprovalKind | undefined {
    if (kind === 'write') { return 'edits'; }
    const command = /^Run command: ([\s\S]*)$/.exec(description)?.[1];
    if (command !== undefined) { return isReadOnlyCommand(command, cwd) ? 'read-commands' : 'commands'; }
    if (/^Run local TypeScript diagnostics/.test(description)) { return 'commands'; }
    if (/^Call MCP tool /.test(description)) { return 'mcp'; }
    if (/^(?:Navigate browser|Click browser|Type text into browser)/.test(description)) { return 'browser'; }
    if (/^Desktop: /.test(description)) { return 'desktop'; }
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
const SENSITIVE_ARGUMENT = /(?:^|[\\/:=])(?:\.env|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.git(?:[\\/]|$)|id_(?:rsa|dsa|ecdsa|ed25519)|credentials|secrets?\.)|\.(?:pem|key|p12|pfx|kdbx)$/i;
/** Windows programs whose options are /x switches (which are not paths). */
const SWITCH_PROGRAMS = new Set(['dir', 'findstr', 'tree', 'where', 'type', 'ver']);

const names = (list: string): Set<string> => new Set(list.split(/\s+/).filter(Boolean));

/** Programs that only print what they are given or what they look at, whatever their options. */
const READERS = names('ls dir pwd cat type head tail wc echo which where whoami stat du df cmp nl realpath basename dirname readlink uname ver');
/** Of those and the searches, the ones a shell wildcard cannot turn into printing a file no one meant to show. */
const WILDCARDS = names('ls dir wc echo where stat du basename dirname');

/**
 * The options a program may have: `short` matches a whole `-x` argument, `long` names the `--options`
 * in full (programs also take them shortened, which is why a shortened one asks).
 */
interface Options { short: RegExp; long: Set<string> }
const GREP: Options = {
    // Not -r, -R, -d and -D (every folder, where an ignored file such as .env would be read too) nor -f
    short: /^-(?:\d+|[inlLcvwxohHsEFPGabqTZ]*(?:[ABCm]\d*|e.*)?)$/,
    long: names(`ignore-case no-ignore-case line-number count files-with-matches files-without-match invert-match word-regexp line-regexp
        only-matching with-filename no-filename extended-regexp fixed-strings perl-regexp basic-regexp color colour context after-context
        before-context max-count regexp quiet silent no-messages text byte-offset`),
};
const PROGRAMS = new Map<string, Options>(Object.entries({
    grep: GREP, egrep: GREP, fgrep: GREP,
    rg: {
        // Not -u, -., -g (they reach ignored and hidden files), -L (links), -z, --pre and --hostname-bin (they run programs)
        short: /^-(?:[inNlcvwxoHIsSFPUqpab0]*(?:[ABCmMdj]\d*|[tT][\w-]*|e.*)?)$/,
        long: names(`ignore-case case-sensitive smart-case line-number no-line-number files-with-matches files-without-match count
            count-matches invert-match word-regexp line-regexp only-matching with-filename no-filename fixed-strings pcre2 multiline
            multiline-dotall heading no-heading color context after-context before-context max-count max-columns max-depth type type-not
            type-list regexp sort sortr files column vimgrep stats json trim text quiet`),
    },
    find: {
        // Not -exec, -ok, -delete, -fprint and the like, nor -L (links)
        short: /^-(?:\d+[a-zA-Z]?|i?name|i?path|i?wholename|i?regex|regextype|type|maxdepth|mindepth|size|[acm]time|[acm]min|[ac]?newer|empty|not|and|or|a|o|prune|print0?|ls|quit|perm|user|group|true|false|depth|mount|xdev|daystart|links|readable|writable|executable)$/,
        long: new Set(),
    },
    // Not -r and -N (every file of a folder), nor -l (runs pr)
    diff: {
        short: /^-(?:[uqsbwBiycaT]+|[UCW]\d*)$/,
        long: names(`brief unified context side-by-side width ignore-case ignore-all-space ignore-space-change ignore-blank-lines color
            report-identical-files suppress-common-lines text minimal`),
    },
    // Not -o and -R (they write), nor -l (links)
    tree: { short: /^-[adfipsughDFvtrcQqNnCAx]*[LPI]?$/, long: names('dirsfirst noreport prune gitignore du si sort filelimit charset') },
    // Not -C (writes), -f, -m and -z
    file: { short: /^-[biILhk]+$/, long: names('brief mime mime-type mime-encoding dereference no-dereference keep-going') },
}));
/** findstr's switches, but /s (every folder), /f and /g (files of names and patterns) and /d. */
const FINDSTR_SWITCH = /^\/[inrlbexvmop]+$/i;

/**
 * Programs whose version can be printed, and the options that do it. `make version` and `node version` would
 * run the project's own code. Not yarn, pnpm, cargo, rustc and dotnet: a project can choose the program they run.
 */
const VERSION_OPTIONS = new Map<string, RegExp>(Object.entries({
    node: /^(?:--version|-v)$/, npm: /^(?:--version|-v)$/, bun: /^(?:--version|-v)$/, deno: /^(?:--version|-V)$/,
    python: /^(?:--version|-V)$/, python3: /^(?:--version|-V)$/, py: /^(?:--version|-V)$/, pip: /^(?:--version|-V)$/, pip3: /^(?:--version|-V)$/,
    go: /^version$/, java: /^--?version$/, javac: /^--?version$/, ruby: /^(?:--version|-v)$/, php: /^(?:--version|-v)$/,
    git: /^(?:--version|version)$/, docker: /^(?:--version|-v|version)$/, make: /^(?:--version|-v)$/, cmake: /^--version$/,
    gcc: /^(?:--version|-v)$/, clang: /^(?:--version|-v)$/,
}));

/** git subcommands that only look, with the options below. */
const GIT_READERS = names(`status log diff show blame ls-files ls-tree rev-parse describe shortlog cat-file merge-base name-rev rev-list
    whatchanged count-objects`);
const GIT: Options = {
    // Of the short ones only -O matters (in grep, which has its own list, it runs a program)
    short: /^-(?:\d+|[^-O].*)$/,
    // Not --output (writes), --ext-diff, --textconv and --show-signature (they run programs), nor --no-index (reads ignored files)
    long: names(`short branch porcelain long show-stash ignored untracked-files ahead-behind no-ahead-behind renames no-renames verbose
    oneline graph decorate no-decorate all branches tags remotes stat shortstat numstat dirstat summary name-only name-status patch no-patch
    patch-with-stat unified cached staged merge-base word-diff color-words color no-color color-moved ignore-all-space ignore-space-change
    ignore-space-at-eol ignore-blank-lines find-renames find-copies find-copies-harder follow first-parent merges no-merges reverse since until
    after before author committer grep all-match invert-grep regexp-ignore-case extended-regexp fixed-strings perl-regexp max-count skip format
    pretty abbrev-commit no-abbrev-commit abbrev no-abbrev date relative-date date-order author-date-order topo-order left-right left-only
    right-only cherry cherry-pick cherry-mark not diff-filter diff-merges full-index binary raw check function-context inter-hunk-context minimal
    patience histogram diff-algorithm exit-code quiet relative no-relative pickaxe-all pickaxe-regex simplify-by-decoration ancestry-path boundary
    parents children objects count walk-reflogs source full-history no-walk cc text no-prefix no-ext-diff no-textconv deleted modified others
    stage unmerged directory no-empty-directory eol exclude-standard exclude error-unmatch full-name full-tree object-only abbrev-ref verify
    show-toplevel show-prefix show-cdup git-dir git-common-dir absolute-git-dir is-inside-work-tree is-bare-repository symbolic
    symbolic-full-name revs-only no-revs always dirty broken contains match exact-match candidates numbered email line-porcelain show-name
    show-number show-email root octopus is-ancestor fork-point independent refs human-readable`),
};
const GIT_GREP: Options = {
    // Not -O and --open-files-in-pager (they run a program), --no-index, --untracked and --no-exclude-standard (ignored files), nor -f
    short: /^-(?:\d+|[aiInlLcwvhHoEFPGqpWzr]*(?:[ABCm]\d*|e.*)?)$/,
    long: names(`line-number column ignore-case files-with-matches name-only files-without-match count word-regexp invert-match extended-regexp
        basic-regexp fixed-strings perl-regexp cached heading break show-function function-context and or not all-match only-matching context
        after-context before-context max-count max-depth full-name color no-color quiet text`),
};
const GIT_CONFIG: Options = {
    short: /^-[lz]$/,
    long: names('get get-all get-regexp list global local system worktree show-origin show-scope name-only null type bool int includes no-includes'),
};
const BRANCH_LISTING = /^(?:-a|-r|-l|-v|-vv|--all|--remotes|--list|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--sort=.*|--color(?:=.*)?|--no-color|--column(?:=.*)?|--points-at)$/;
/** With one of these, `git branch` lists, and its other words are patterns or commits. */
const BRANCH_LIST_MODE = /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/;
const TAG_LISTING = /^(?:-l|--list|-n\d*|-i|--ignore-case|--sort=.*|--contains|--no-contains|--merged|--no-merged|--points-at|--column(?:=.*)?|--no-column|--format=.*|--color(?:=.*)?)$/;

/** A word of a command, and whether it has a wildcard the shell expands (one outside quotes). */
interface Word { text: string; wildcard: boolean }

/**
 * Split a command line into words as the shell will; undefined when that is not certain: quotes that do not
 * close, an escape (`-delet\e` is -delete to a shell), or a ' or , for cmd.exe, which reads them its own way.
 */
function shellWords(command: string, windows: boolean): Word[] | undefined {
    const words: Word[] = [];
    let current: Word | undefined;
    let quote: string | undefined;
    const text = command.trim();
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        // A backslash is a folder separator on Windows, but not before a quote.
        if (char === '\\' && (windows ? text[i + 1] === '"' : !quote || /["'\\$`]/.test(text[i + 1] ?? ''))) { return undefined; }
        if (quote) {
            if (char === quote) { quote = undefined; } else { current!.text += char; }
            continue;
        }
        if (/\s/.test(char)) {
            if (char !== ' ' && char !== '\t') { return undefined; }   // a shell does not split at other spaces
            if (current) { words.push(current); current = undefined; }
            continue;
        }
        current ??= { text: '', wildcard: false };
        if (windows && (char === '\'' || char === ',')) { return undefined; }   // cmd.exe splits at a comma
        if (char === '"' || char === '\'') { quote = char; continue; }
        if (/[*?[]/.test(char)) { current.wildcard = true; }
        current.text += char;
    }
    if (quote) { return undefined; }
    if (current) { words.push(current); }
    return words;
}

/** The words of a command line; undefined when they are not certain (see shellWords). */
export function commandWords(command: string, windows = process.platform === 'win32'): string[] | undefined {
    return shellWords(command, windows)?.map(word => word.text);
}

/** Whether every option is one of these, also after a `--`: it may be the value of the option before it (`grep -e -- -r .`). */
function optionsAllowed(args: string[], { short, long }: Options): boolean {
    for (const arg of args) {
        if (!arg.startsWith('-') || arg === '-' || arg === '--') { continue; }
        if (arg.startsWith('--') ? !long.has(arg.slice(2).split('=')[0]) : !short.test(arg)) { return false; }
    }
    return true;
}

function gitReadOnly(args: string[]): boolean {
    // Before the subcommand only --no-pager. Not -C: a folder can bring its own git settings, which name programs to run.
    const [sub, ...rest] = args[0] === '--no-pager' ? args.slice(1) : args;
    switch (sub) {
        case 'grep': return optionsAllowed(rest, GIT_GREP);
        case 'config': return rest.some(arg => /^(?:--get|--get-all|--get-regexp|--list|-l)$/.test(arg)) && optionsAllowed(rest, GIT_CONFIG);
        // Listing only: every option lists, and names (patterns) only where git reads them as such.
        case 'branch':
            if (rest.some(arg => arg.startsWith('-') && !BRANCH_LISTING.test(arg))) { return false; }
            return rest.every(arg => arg.startsWith('-')) || rest.some(arg => BRANCH_LIST_MODE.test(arg));
        case 'tag':
            if (rest.some(arg => arg.startsWith('-') && !TAG_LISTING.test(arg))) { return false; }
            return !rest.length || rest.some(arg => arg === '-l' || arg === '--list');
        case 'remote': return !rest.length || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose'));
        case 'stash': return (rest[0] === 'list' || rest[0] === 'show') && optionsAllowed(rest, GIT);
        case 'worktree': return rest[0] === 'list' && optionsAllowed(rest, GIT);
        case 'reflog': return (!rest.length || rest[0] === 'show') && optionsAllowed(rest, GIT);
        default: return GIT_READERS.has(sub) && optionsAllowed(rest, GIT);
    }
}

/** Whether the program, with these arguments, is one known to only look and print. */
function onlyLooks(program: string, args: string[]): boolean {
    if (args.length === 1 && VERSION_OPTIONS.get(program)?.test(args[0])) { return true; }
    if (program === 'git') { return gitReadOnly(args); }
    if (READERS.has(program)) { return true; }
    if (program === 'findstr') { return args.every(arg => !/^[-/]/.test(arg) || FINDSTR_SWITCH.test(arg)); }
    const options = PROGRAMS.get(program);
    return !!options && optionsAllowed(args, options);
}

const isInside = (root: string, target: string): boolean => {
    const relative = path.relative(root, target);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

/**
 * Whether the shell would run a program the project brings instead of the system's: from a PATH folder inside
 * it (npx and npm scripts add node_modules/.bin), or on Windows from the folder itself, where cmd.exe looks first.
 */
function projectProgram(program: string, root: string, windows: boolean): boolean {
    const extensions = windows ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
    for (const folder of [...(windows ? ['.'] : []), ...(process.env.PATH ?? '').split(path.delimiter)]) {
        const at = path.resolve(root, folder || '.');
        if (!extensions.some(extension => fs.existsSync(path.join(at, program + extension)))) { continue; }
        return isInside(root, fs.realpathSync(at));
    }
    return false;
}

/**
 * Whether the command, run in this folder, reads only what Codico may read: the program is the system's, and no
 * file it names leads out of the project (a link), is a secret, or is kept from Codico (.codicoignore, .copilotignore).
 */
function readsOnlyProject(program: string, args: string[], cwd: string, windows: boolean): boolean {
    try {
        const root = fs.realpathSync(cwd);
        if (projectProgram(program, root, windows)) { return false; }
        const rules: CompiledRule[] = ['.copilotignore', '.codicoignore'].map(name => path.join(root, name))
            .flatMap(file => fs.existsSync(file) ? compileIgnoreRules(fs.readFileSync(file, 'utf8')) : []);
        // A search of every folder would read the files kept from Codico too.
        if (rules.length && (program === 'rg' || (program === 'git' && args.includes('grep')))) { return false; }
        const kept = (file: string): boolean => {
            const parts = file.split(/[\\/]/).filter(part => part && part !== '.');
            return parts.some((_, i) => ignoredByRules(rules, parts.slice(0, i + 1).join('/')));
        };
        for (const arg of args) {
            // The word, the value of --option=value, and the file of HEAD:file
            for (const name of new Set([arg, arg.slice(arg.indexOf('=') + 1), arg.slice(arg.lastIndexOf(':') + 1)])) {
                if (!name) { continue; }
                if (kept(name)) { return false; }
                const file = path.resolve(root, name);
                if (!fs.existsSync(file)) { continue; }   // a pattern, a commit, an option
                // Two folders: diff prints the files of the same name in them, whatever they are.
                if (program === 'diff' && fs.statSync(file).isDirectory()) { return false; }
                const real = fs.realpathSync(file);
                const relative = path.relative(root, real);
                if (!isInside(root, real) || SENSITIVE_ARGUMENT.test(relative) || kept(relative)) { return false; }
            }
        }
        return true;
    } catch { return false; }   // not certain: ask
}

/**
 * True when the command only reads: a program known to look and print, with options known to do only that, no
 * shell syntax, and no argument outside the project or naming a secret. With `cwd` (the folder it would run in),
 * the program and the files it names are checked on disk too.
 */
export function isReadOnlyCommand(command: string, cwd?: string, windows = process.platform === 'win32'): boolean {
    if (!command.trim() || command.length > 500 || SHELL_SYNTAX.test(command)) { return false; }
    const words = shellWords(command, windows);
    if (!words?.length || /[\\/]/.test(words[0].text)) { return false; }   // a program from a path: unknown
    const program = words[0].text.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    const args = words.slice(1).map(word => word.text);
    if (!onlyLooks(program, args)) { return false; }
    // The shell turns a wildcard into file names: a secret's, or one that looks like an option. On Windows the program
    // does it, quoted or not; there only the pattern a search looks for may have one.
    const pattern = /^(?:[ef]?grep|rg|findstr)$/.test(program) ? args.findIndex(arg => !/^[-/]/.test(arg)) : -1;
    if (!WILDCARDS.has(program) && words.slice(1).some((word, i) => word.wildcard ||
        (windows && program !== 'git' && program !== 'find' && i !== pattern && /[*?]/.test(word.text)))) { return false; }
    // Nothing outside the project, and no secret, even to read: the words, and the values of --option=value.
    for (const arg of args) {
        if (SENSITIVE_ARGUMENT.test(arg)) { return false; }
        if (windows && program !== 'git' && /~\d/.test(arg)) { return false; }   // a short name: ENV~1
        const value = /^--?[\w-]+=(.*)$/.exec(arg)?.[1];
        for (const word of value === undefined ? [arg] : [arg, value]) {
            const cmdSwitch = SWITCH_PROGRAMS.has(program) && /^\/[a-z?]{1,3}$/i.test(word);   // dir /s, findstr /i
            if (/^(?:[a-z]:|[\\/]|~)/i.test(word) && !cmdSwitch) { return false; }
            if (/(?:^|[\\/=:])\.\.(?:[\\/]|$)/.test(word)) { return false; }
        }
    }
    return cwd === undefined || readsOnlyProject(program, args, cwd, windows);
}
