/** Live suggestions for the input box: slash commands at the start of the line, @agents and @files anywhere. */

export interface CommandSource { name: string; description: string; arg?: string }

export interface Suggestion {
    /** Text that replaces the typed token. */
    insert: string;
    label: string;
    hint?: string;
    /** Enter on this suggestion also sends the line (a command that needs nothing more). */
    submit?: boolean;
}

export interface Suggestions {
    kind: 'command' | 'mention';
    items: Suggestion[];
    /** The span of the line the chosen suggestion replaces. */
    start: number;
    end: number;
}

export interface SuggestionSources {
    commands: CommandSource[];
    agents: string[];
    files: (fragment: string, limit: number) => string[];
}

/** Files offered for one @fragment. The list scrolls: it can be longer than what is shown at once. */
const MAX_FILES = 50;

/** A path as an @mention: in quotes when it has a space, so all of it is taken as the name. */
export function mentionText(file: string): string { return /["'\s]/.test(file) ? `@"${file}"` : '@' + file; }

/**
 * The rows of a long list around the chosen one, and a last row that says there are more when they do
 * not all fit. `row` draws one item.
 */
export function suggestionRows<T>(items: T[], selected: number, rows: number, row: (item: T, index: number) => string, more: (text: string) => string): string[] {
    if (items.length <= rows) { return items.map(row); }
    const visible = Math.max(1, rows - 1);
    const top = Math.max(0, Math.min(selected - Math.floor(visible / 2), items.length - visible));
    return [...items.slice(top, top + visible).map((item, i) => row(item, top + i)), more(`  ${selected + 1} of ${items.length} · ↑↓ for more`)];
}

/** Suggestions for the token at the cursor, or undefined when there is nothing to suggest. */
export function suggest(line: string, cursor: number, sources: SuggestionSources, limit = MAX_FILES): Suggestions | undefined {
    const before = line.slice(0, cursor);
    // A slash command: the whole line so far is "/" plus letters, with nothing after the cursor.
    if (/^\/[\w:.-]*$/.test(before) && !line.slice(cursor).trim()) {
        const query = before.slice(1).toLowerCase();
        const starts = sources.commands.filter(c => c.name.slice(1).toLowerCase().startsWith(query));
        const contains = query ? sources.commands.filter(c => !starts.includes(c) && c.name.slice(1).toLowerCase().includes(query)) : [];
        // A name that is typed in full comes first: Enter on /mode must not run /model.
        const exact = starts.filter(c => c.name.slice(1).toLowerCase() === query);
        const items = [...exact, ...starts.filter(c => !exact.includes(c)), ...contains].map(c => ({
            insert: c.name + (c.arg ? ' ' : ''), label: c.name, hint: c.description, submit: !c.arg,
        }));
        return items.length ? { kind: 'command', items, start: 0, end: line.length } : undefined;
    }
    // An @mention: "@" at the start or after a space, up to the cursor, with no space in it unless it is in quotes.
    const mention = /(?:^|\s)@(?:"([^"\n]*)|([^\s"]*))$/.exec(before);
    if (mention) {
        const quoted = mention[1] !== undefined;
        const fragment = quoted ? mention[1] : mention[2];
        const start = cursor - fragment.length - (quoted ? 2 : 1);
        const lower = fragment.toLowerCase();
        const agents = sources.agents.filter(a => a.toLowerCase().startsWith(lower))
            .map(a => ({ insert: '@' + a + ' ', label: '@' + a, hint: 'agent' }));
        const files = sources.files(fragment, limit).map(f => {
            // A folder ends with "/": its name is the part before it.
            const folder = f.endsWith('/');
            const slash = f.lastIndexOf('/', folder ? f.length - 2 : f.length);
            return { insert: mentionText(f) + ' ', label: '@' + f.slice(slash + 1), hint: slash >= 0 ? f.slice(0, slash) : folder ? 'folder' : 'file' };
        });
        const items = [...agents, ...files].slice(0, limit);
        return items.length ? { kind: 'mention', items, start, end: cursor } : undefined;
    }
    return undefined;
}

/** The line and cursor after choosing a suggestion. */
export function applySuggestion(line: string, choice: Suggestion, at: Suggestions): { line: string; cursor: number } {
    const head = line.slice(0, at.start) + choice.insert;
    return { line: head + line.slice(at.end), cursor: head.length };
}
