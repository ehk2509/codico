'use strict';
// The timeline of a conversation (/timeline): each request with its steps in time, kept with the saved
// conversation, and played again by codico history replay.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

const p = m.painter(false);
/** The console's own symbols: Windows' classic console has plain ones. */
const S = m.SYMBOLS;
const esc = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const T = Date.UTC(2026, 11, 22, 10, 0, 0);
const plainKey = name => ({ name, ctrl: false, meta: false, shift: false });

/** A conversation of two requests: reads and a command that ran together, a review, an answer. */
function conversation() {
  const talk = new m.Conversation();
  talk.add({ kind: 'you', text: 'fix the parser', place: 0, at: T, tokens: 12_300 });
  talk.add({ kind: 'step', title: 'Read(src/parser.ts)', summary: '120 lines', output: 'export function parse() {}', diff: false, failed: false, at: T + 1000, seconds: 0.1, tool: 'read_file' });
  talk.add({ kind: 'step', title: 'Update(src/parser.ts)', summary: '+4 −1', output: '-old\n+new', diff: true, failed: false, at: T + 5000, seconds: 0.05, tool: 'edit_file' });
  talk.add({ kind: 'step', title: 'Bash(npm test)', summary: 'Exited with code 1', output: '1 failing', diff: false, failed: true, at: T + 6000, seconds: 12.4, tool: 'run_terminal' });
  talk.add({ kind: 'note', text: 'Review: 1 problem\n- src/parser.ts: empty input still throws', at: T + 20_000, warn: true });
  talk.add({ kind: 'codico', text: 'The parser now reads empty input.', at: T + 48_000 });
  talk.add({ kind: 'you', text: 'and the tests?', place: 9, at: T + 120_000 });
  talk.add({ kind: 'codico', text: 'They pass.', at: T + 130_000 });
  return talk;
}

test('time in a request: offsets, durations and where a step falls along it', () => {
  assert.equal(m.clock(0), '0:00');
  assert.equal(m.clock(75.9), '1:15');
  assert.equal(m.clock(3725), '1:02:05');
  // A step a quarter of the way in that takes half the time: the bar starts a quarter of the width in.
  assert.deepEqual(m.bar(T + 25_000, 50, T, T + 100_000, 20), { before: 5, length: 10 });
  assert.deepEqual(m.bar(T, 0, T, T + 100_000, 20), { before: 0, length: 1 }, 'an instant step is still seen');
  assert.deepEqual(m.bar(T + 99_000, 30, T, T + 100_000, 20), { before: 19, length: 1 }, 'it stays within the bar');
  const found = m.spans(conversation().blocks);
  assert.equal(found.length, 2);
  assert.equal(found[0].request.text, 'fix the parser');
  assert.equal(found[0].parts.length, 5);
  assert.equal(found[0].start, T);
  assert.equal(found[0].end, T + 48_000);
});

test('/timeline shows each request with its time, length and tokens, and its steps along it', () => {
  const view = m.timelineView(conversation(), { paint: p, copy: () => {}, time: () => '10:00' });
  assert.equal(view.title(), '● Timeline · 2 requests · 3 steps · 58s of work · 12.3k tokens');
  const rows = view.rows(110, undefined).map(row => row.text);
  assert.match(rows[0], new RegExp(`^ ${esc(S.open)} ${esc(S.prompt)} fix the parser\\s+10:00 · 48s · 12\\.3k tokens$`));
  const command = rows.find(row => row.includes('Bash(npm test)'));
  assert.match(command, new RegExp(`^ ${esc(S.folded)} 0:06  ${esc(S.cross)} Bash\\(npm test\\)  Exited with code 1\\s+12s  ▕\\s*█+\\s*▏$`));
  // Where the command ran: 6 s into 48, for 12.4 s.
  const cells = command.slice(command.indexOf('▕') + 1, command.indexOf('▏'));
  assert.equal(cells.length, 40);
  assert.equal(cells.indexOf('█'), 5);
  assert.equal(cells.split('█').length - 1, 10);
  assert.ok(rows.some(row => new RegExp(`^\\s+0:20  ${esc(S.branch)} Review: 1 problem$`).test(row)));
  assert.ok(rows.some(row => /^\s+- src\/parser\.ts: empty input still throws$/.test(row)));
  assert.ok(rows.some(row => /^\s+0:48  answered: The parser now reads empty input\.$/.test(row)));
  // A narrow screen leaves the bars out.
  assert.ok(!view.rows(60, undefined).some(row => row.text.includes('▕')));
});

test('in /timeline a step opens to its output, a request folds, r goes back to a request and c copies', () => {
  const copied = [];
  const back = [];
  const talk = conversation();
  const view = m.timelineView(talk, { paint: p, copy: text => copied.push(text), time: () => '10:00', rewind: request => { back.push(request.text); return request.place === 9 ? 'not that one' : undefined; } });
  const items = () => view.rows(110, undefined).filter(row => row.item !== undefined);
  const [first, read, update] = items();
  assert.equal(view.key(undefined, plainKey('return'), update.item), 'changed');
  const open = view.rows(110, update.item).map(row => row.text);
  assert.ok(open.some(row => /^\s+-old$/.test(row)) && open.some(row => /^\s+\+new$/.test(row)), 'the change shows');
  assert.deepEqual(view.key('c', plainKey('c'), read.item), { notice: 'copied the output of this step' });
  assert.deepEqual(copied, ['export function parse() {}']);
  // r on a step goes back to its request.
  assert.equal(view.key('r', plainKey('r'), read.item), 'close');
  assert.deepEqual(back, ['fix the parser']);
  const second = items().find(row => row.text.includes('and the tests?'));
  assert.deepEqual(view.key('r', plainKey('r'), second.item), { notice: 'not that one' });
  assert.equal(view.key(undefined, plainKey('return'), first.item), 'changed');
  assert.ok(!view.rows(110, undefined).some(row => row.text.includes('Bash(npm test)')), 'the request folded');
});

test('what the agent did is recorded with its time: steps, answers, reviews, checks and the tokens of each request', () => {
  const talk = new m.Conversation();
  const record = new m.Recorder(talk);
  talk.add({ kind: 'you', text: 'go', place: 0, at: Date.now() });
  record.take({ type: 'usage', promptTokens: 1000, completionTokens: 200 });
  record.take({ type: 'toolStart', callId: 'a', tool: 'run_terminal', text: 'npm test' });
  record.take({ type: 'toolResult', callId: 'a', tool: 'run_terminal', ok: true, text: 'Exit code: 0\nok' });
  record.take({ type: 'verification', ok: true, text: 'npm test passed after the last edit' });
  record.take({ type: 'review', ok: true, argument: 'm', findings: ['src/a.js: wrong'], final: false });
  record.take({ type: 'model', argument: 'a', tool: 'rate-limited', text: 'b' });
  record.take({ type: 'usage', promptTokens: 300, completionTokens: 20 });
  record.take({ type: 'text', text: 'Done.' });
  const [request, step, check, review, model, answer] = talk.blocks;
  assert.equal(request.tokens, 1520);
  assert.equal(step.tool, 'run_terminal');
  assert.ok(step.at && step.seconds !== undefined);
  assert.deepEqual([check.kind, check.text, !!check.warn], ['note', 'npm test passed after the last edit', false]);
  assert.deepEqual([review.text, review.warn], ['Review: 1 problem\n- src/a.js: wrong', true]);
  assert.equal(model.text, 'a is rate-limited: going on with b');
  assert.ok(answer.kind === 'codico' && answer.at);
  // The conversation view shows the notes too.
  const rows = m.conversationView(talk, { paint: p, toolNames: new Set(), copy: () => {} }).rows(80, undefined).map(row => row.text);
  assert.ok(rows.some(row => row.endsWith(`${S.branch}  Review: 1 problem`)));
});

test('the timeline is saved with the conversation and comes back when it is continued, its requests still in place', t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-timeline-')));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-timeline-home-')));
  t.after(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });
  const previous = process.env.HOME;
  const previousProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => { process.env.HOME = previous; if (previousProfile === undefined) { delete process.env.USERPROFILE; } else { process.env.USERPROFILE = previousProfile; } });
  const store = new m.SessionStore(cwd);
  // 320 messages: the first 20 are cut when it is saved.
  const history = Array.from({ length: 320 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i}` }));
  const talk = conversation();
  talk.blocks[6].place = 100;
  const session = { version: 1, id: '7f3c9a2e-1111-4222-8333-944455556666', workspace: store.workspace, model: 'm', updatedAt: new Date().toISOString(), history, timeline: m.savedTimeline(talk.blocks) };
  store.save(session);
  const loaded = store.load(session.id);
  assert.equal(loaded.timeline.length, 8);
  assert.deepEqual(loaded.timeline.filter(entry => entry.kind === 'you').map(entry => entry.place), [undefined, 80], 'the first request was cut; the second moved with the history');
  const blocks = m.restoredBlocks(loaded.timeline);
  assert.equal(blocks[3].seconds, 12.4);
  assert.equal(blocks[3].tool, 'run_terminal');
  assert.equal(blocks[0].tokens, 12_300);
  // What a file holds is checked: a wrong part is left out.
  const file = path.join(store.root, `${session.id}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.timeline.push({ kind: 'step', title: 5 }, { kind: 'nothing' }, 'text', { kind: 'note', text: 'kept', at: -3 });
  fs.writeFileSync(file, JSON.stringify(raw));
  const checked = store.load(session.id).timeline;
  assert.equal(checked.length, 10);
  assert.deepEqual(checked.at(-2), { kind: 'step', title: '', summary: '', output: '', diff: false, failed: false, at: 0, seconds: 0 });
  assert.deepEqual(checked.at(-1), { kind: 'note', text: 'kept', at: 0 });
});

test('a saved conversation plays again as it happened, faster, or all at once', async () => {
  const entries = m.savedTimeline(conversation().blocks);
  let all = '';
  await m.playTimeline(entries, { paint: p, width: 80, toolNames: new Set(), speed: 0, write: text => { all += text; } });
  const [you, dot, branch] = [S.prompt, S.dot, S.branch];
  assert.ok(all.startsWith(`\n${you} fix the parser\n${dot} Read(src/parser.ts)\n  ${branch}  120 lines\n${dot} Update(src/parser.ts)\n  ${branch}  +4 −1\n${dot} Bash(npm test)\n  ${branch}  Exited with code 1 · 12.4s\n  ${branch}  Review: 1 problem\n     - src/parser.ts: empty input still throws\n\nThe parser now reads empty input.\n`), all);
  // Paced: the gaps are divided by the speed and held to the longest wait.
  const times = [];
  const started = Date.now();
  await m.playTimeline(entries, { paint: p, width: 80, toolNames: new Set(), speed: 1000, longest: 40, write: () => { times.push(Date.now() - started); } });
  assert.equal(times.length, entries.length);
  assert.ok(times.at(-1) >= 60 && times.at(-1) < 1000, `took ${times.at(-1)} ms`);
  // Stopped: nothing more is played.
  const stop = new AbortController();
  let count = 0;
  await m.playTimeline(entries, { paint: p, width: 80, toolNames: new Set(), speed: 1, longest: 5, write: () => { if (++count === 2) { stop.abort(); } }, signal: stop.signal });
  assert.equal(count, 2);
  // A conversation saved without times: its parts, a moment apart.
  const untimed = m.untimedEntries(m.replayItems([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]));
  assert.deepEqual(untimed.map(entry => [entry.kind, entry.at]), [['you', 0], ['codico', 0]]);
});
