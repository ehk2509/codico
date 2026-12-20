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

const MAX_ITEMS = 8;

/** Suggestions for the token at the cursor, or undefined when there is nothing to suggest. */
export function suggest(line: string, cursor: number, sources: SuggestionSources, limit = MAX_ITEMS): Suggestions | undefined {
    const before = line.slice(0, cursor);
    // A slash command: the whole line so far is "/" plus letters, with nothing after the cursor.
    if (/^\/[\w:.-]*$/.test(before) && !line.slice(cursor).trim()) {
        const query = before.slice(1).toLowerCase();
        const starts = sources.commands.filter(c => c.name.slice(1).toLowerCase().startsWith(query));
        const contains = query ? sources.commands.filter(c => !starts.includes(c) && c.name.slice(1).toLowerCase().includes(query)) : [];
        const items = [...starts, ...contains].slice(0, limit).map(c => ({
            insert: c.name + (c.arg ? ' ' : ''), label: c.name, hint: c.description, submit: !c.arg,
        }));
        return items.length ? { kind: 'command', items, start: 0, end: line.length } : undefined;
    }
    // An @mention: "@" at the start or after a space, up to the cursor, with no space in it.
    const mention = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (mention) {
        const fragment = mention[1];
        const start = cursor - fragment.length - 1;
        const lower = fragment.toLowerCase();
        const agents = sources.agents.filter(a => a.toLowerCase().startsWith(lower))
            .map(a => ({ insert: '@' + a + ' ', label: '@' + a, hint: 'agent' }));
        const files = sources.files(fragment, limit).map(f => {
            const slash = f.lastIndexOf('/');
            return { insert: '@' + f + ' ', label: '@' + (slash >= 0 ? f.slice(slash + 1) : f), hint: slash >= 0 ? f.slice(0, slash) : 'file' };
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
