/**
 * `codico history`: the conversations saved for this folder.
 *   codico history [--limit n] [--json]      list them, newest first
 *   codico history show <id>                  print one (what was asked and answered)
 *   codico history export <id> [-o file]      save one as HTML (or Markdown with a .md name)
 *   codico history rename <id> <title…>       give one a name
 *   codico history star|unstar <id>           mark one as a favourite (listed first)
 *   codico history search <words…>            the ones that mention all the words
 *   codico history delete <id>                delete one
 * An id can be shortened to its first characters. `--starred` lists the favourites only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChatMessage } from '../../openRouterClient';
import { messageText } from '../../historyCompaction';
import { questionsAsText } from '../../clarify';
import { SavedSession, SessionStore, SessionSummary, typedRequests } from '../sessions';
import { CommandContext, takeOption, timeAgo } from './context';
import { playTimeline, replayItems, untimedEntries } from '../replay';
import { getNativeToolDefinitions } from '../../nativeTools';

/** The conversation as turns a person reads: requests, answers and the tools used in between. */
export function readableTurns(history: ChatMessage[]): { role: 'you' | 'codico' | 'tools'; text: string }[] {
    const turns: { role: 'you' | 'codico' | 'tools'; text: string }[] = [];
    const typed = new Set(typedRequests(history, 100_000));
    for (const message of history) {
        const text = messageText(message).trim();
        if (message.role === 'user') {
            const request = [...typed].find(t => text.endsWith(t.trim()) || text === t);
            if (request !== undefined) { turns.push({ role: 'you', text: request.trim() }); }
            continue;
        }
        if (message.role === 'assistant') {
            const calls = (message as { nativeToolCalls?: { name: string }[] }).nativeToolCalls ?? [];
            if (text) { turns.push({ role: 'codico', text: questionsAsText(text) }); }
            if (calls.length) { turns.push({ role: 'tools', text: calls.map(c => c.name).join(', ') }); }
        }
    }
    return turns;
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function sessionHtml(session: SavedSession): string {
    const title = session.title || typedRequests(session.history, 80)[0] || 'Codico conversation';
    const body = readableTurns(session.history).map(turn =>
        turn.role === 'tools' ? `<p class="tools">used: ${escapeHtml(turn.text)}</p>`
            : `<section class="${turn.role}"><h2>${turn.role === 'you' ? 'You' : 'Codico'}</h2><pre>${escapeHtml(turn.text)}</pre></section>`).join('\n');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#656d76;--you:#eef4ff;--codico:#f6f8fa;--line:#d0d7de}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--you:#132339;--codico:#161b22;--line:#30363d}}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 16px}
header{border-bottom:1px solid var(--line);margin-bottom:1rem}header p{color:var(--muted);margin:.2rem 0 1rem}
section{border:1px solid var(--line);border-radius:8px;padding:.6rem .9rem;margin:.8rem 0}
section.you{background:var(--you)}section.codico{background:var(--codico)}
h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:0 0 .3rem}
pre{white-space:pre-wrap;word-wrap:break-word;font:14px/1.5 ui-monospace,Consolas,monospace;margin:0}
.tools{color:var(--muted);font-size:.85rem;margin:.2rem .9rem}
</style></head><body>
<header><h1>${escapeHtml(title)}</h1><p>${escapeHtml(session.model)} · ${escapeHtml(new Date(session.updatedAt).toLocaleString())} · ${escapeHtml(session.workspace)}</p></header>
${body}
</body></html>
`;
}

export function sessionMarkdown(session: SavedSession): string {
    const title = session.title || typedRequests(session.history, 80)[0] || 'Codico conversation';
    const turns = readableTurns(session.history).map(turn =>
        turn.role === 'tools' ? `_used: ${turn.text}_` : `### ${turn.role === 'you' ? 'You' : 'Codico'}\n\n${turn.text}`);
    return `# ${title}\n\n${session.model} · ${session.updatedAt}\n\n${turns.join('\n\n')}\n`;
}

export async function historyCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const store = new SessionStore(ctx.cwd);
    const [action = 'list', ...rest] = args;
    const pick = (id: string | undefined): SavedSession => {
        if (!id) { throw new Error(`codico history ${action} needs a conversation id (see codico history)`); }
        const found = store.find(id);
        if (!found) { throw new Error(`No single conversation in this folder starts with "${id}"`); }
        return found;
    };
    const line = (s: SessionSummary, excerpt?: string): string =>
        `${s.starred ? p.yellow('★') : ' '} ${p.bold(s.id.slice(0, 8))}  ${p.gray(timeAgo(s.updatedAt).padEnd(11))} ${s.title.slice(0, 70)}  ${p.gray(`${s.requests} request${s.requests === 1 ? '' : 's'} · ${s.model}`)}\n`
        + (excerpt ? `             ${p.gray('… ' + excerpt)}\n` : '');
    if (action === 'search' || (action.startsWith('--') && args.includes('--search'))) {
        const [flagged, words] = takeOption(args.filter(a => a !== 'search'), '--search', true);
        const query = [flagged, ...words.filter(a => !a.startsWith('--'))].filter(Boolean).join(' ').trim();
        if (!query) { throw new Error('codico history search needs words to look for'); }
        const found = store.search(query);
        if (ctx.json) { out.write(JSON.stringify(found, null, 2) + '\n'); return 0; }
        if (!found.length) { out.write(p.gray(`No conversation in this folder mentions "${query}".`) + '\n'); return 0; }
        for (const s of found) { out.write(line(s, s.excerpt)); }
        return 0;
    }
    if (action === 'list' || action.startsWith('--')) {
        const options = action.startsWith('--') ? args : rest;
        const [limitText, afterLimit] = takeOption(options, '--limit', true);
        const [starredOnly] = takeOption(afterLimit, '--starred', false);
        const limit = limitText ? Math.max(1, Number(limitText) || 50) : 50;
        // Favourites first, then the newest.
        const all = store.list();
        const sessions = [...all.filter(s => s.starred), ...(starredOnly ? [] : all.filter(s => !s.starred))].slice(0, limit);
        if (ctx.json) { out.write(JSON.stringify(sessions, null, 2) + '\n'); return 0; }
        if (!sessions.length) { out.write(p.gray(starredOnly ? 'No starred conversations in this folder.' : 'No saved conversations in this folder.') + '\n'); return 0; }
        for (const s of sessions) { out.write(line(s)); }
        out.write(p.gray(`\nResume one with: codico --resume <id>   ·   codico history show|replay|export|rename|star|search|delete`) + '\n');
        return 0;
    }
    if (action === 'star' || action === 'unstar') {
        const session = pick(rest[0]);
        session.starred = action === 'star' || undefined;
        store.save(session, false);
        out.write(`${p.green('✓')} ${session.id.slice(0, 8)} ${action === 'star' ? 'starred' : 'unstarred'}\n`);
        return 0;
    }
    if (action === 'show') {
        const session = pick(rest[0]);
        if (ctx.json) { out.write(JSON.stringify(readableTurns(session.history), null, 2) + '\n'); return 0; }
        for (const turn of readableTurns(session.history)) {
            out.write(turn.role === 'tools' ? p.gray(`  used: ${turn.text}`) + '\n' : `\n${p.bold(turn.role === 'you' ? 'You' : 'Codico')}\n${turn.text}\n`);
        }
        return 0;
    }
    if (action === 'replay') {
        const [speedText, remaining] = takeOption(rest, '--speed', true);
        const session = pick(remaining[0]);
        const speed = speedText === undefined ? 10 : Number(speedText);
        if (!Number.isFinite(speed) || speed < 0) { throw new Error('--speed takes a number of times faster, such as 4 (0: all at once)'); }
        const entries = session.timeline?.length ? session.timeline : untimedEntries(replayItems(session.history, session.marks));
        if (ctx.json) { out.write(JSON.stringify(entries, null, 2) + '\n'); return 0; }
        const stop = new AbortController();
        const interrupted = (): void => stop.abort();
        process.once('SIGINT', interrupted);
        const requests = entries.filter(entry => entry.kind === 'you').length;
        const paced = ctx.out.isTTY && speed > 0;
        out.write(p.gray(`  ${session.title?.trim() || 'Conversation'} ${session.id.slice(0, 8)} · ${requests} request${requests === 1 ? '' : 's'} · ${timeAgo(session.updatedAt)}${paced ? ` · ${speed}× as fast · ctrl+c stops` : ''}${session.timeline?.length ? '' : ' · saved without times'}`) + '\n');
        try {
            await playTimeline(entries, { paint: p, width: Math.max(40, (ctx.out.columns || 80) - 1), toolNames: new Set(getNativeToolDefinitions().map(tool => tool.name)),
                speed: paced ? speed : 0, write: text => { out.write(text); }, signal: stop.signal });
        } finally { process.off('SIGINT', interrupted); }
        out.write('\n' + p.gray(stop.signal.aborted ? '  ── stopped ──' : '  ── end of the conversation ──') + '\n');
        return 0;
    }
    if (action === 'export') {
        const [target, remaining] = takeOption(rest, '-o', true);
        const [longTarget, remaining2] = takeOption(remaining, '--output', true);
        const session = pick(remaining2[0]);
        const file = path.resolve(ctx.cwd, target ?? longTarget ?? `codico-${session.id.slice(0, 8)}.html`);
        fs.writeFileSync(file, /\.md$/i.test(file) ? sessionMarkdown(session) : sessionHtml(session));
        out.write(`${p.green('✓')} Saved ${file}\n`);
        return 0;
    }
    if (action === 'rename') {
        const session = pick(rest[0]);
        const title = rest.slice(1).join(' ').trim();
        if (!title) { throw new Error('codico history rename <id> <title> needs a title'); }
        session.title = title.slice(0, 200);
        store.save(session, false);
        out.write(`${p.green('✓')} ${session.id.slice(0, 8)} is now "${session.title}"\n`);
        return 0;
    }
    if (action === 'delete') {
        const session = pick(rest[0]);
        store.remove(session.id);
        out.write(`${p.green('✓')} Deleted ${session.id.slice(0, 8)}\n`);
        return 0;
    }
    throw new Error(`Unknown history action "${action}" (list, show, export, rename, star, unstar, search, delete)`);
}
