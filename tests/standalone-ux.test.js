'use strict';
// The standalone CLI's input and display: key routing, multi-line input and paste, suggestions,
// the input box layout, tables, diffs of file changes, and the status-line facts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const m = require('../dist/standalone.js');

const tick = () => new Promise(resolve => setImmediate(resolve));

/** A fake key source with a fake "readline" listener that types characters and submits on return. */
function keyboard() {
  const input = new EventEmitter();
  const line = { line: '', cursor: 0 };
  const submitted = [];
  input.on('keypress', (text, key) => {
    if (key && (key.name === 'return' || key.name === 'enter')) { submitted.push(line.line); line.line = ''; line.cursor = 0; return; }
    if (text && text.length === 1 && text >= ' ') { m.insertText(line, text); }
  });
  let redraws = 0;
  const router = new m.KeyRouter(input, line, () => { redraws++; });
  const press = (text, key = {}) => input.emit('keypress', text, { name: key.name ?? (text && /^[a-z]$/i.test(text) ? text.toLowerCase() : undefined), ...key });
  const typeText = text => { for (const ch of text) { ch === '\r' ? press('\r', { name: 'return' }) : press(ch); } };
  return { input, line, submitted, router, press, typeText, redraws: () => redraws };
}

test('a lone Enter sends the line once the burst is over; Ctrl+J and Alt+Enter add a new line', async () => {
  const k = keyboard();
  k.router.use((text, key) => {
    if (key.name === 'enter' || (key.name === 'return' && key.meta)) { k.router.insert('\n'); return true; }
    return false;
  });
  k.typeText('first');
  k.press('\n', { name: 'enter' });            // Ctrl+J
  k.typeText('second');
  k.press(undefined, { name: 'return', meta: true });   // Alt+Enter
  k.typeText('third');
  assert.equal(k.line.line, 'first\nsecond\nthird');
  k.press('\r', { name: 'return' });
  assert.deepEqual(k.submitted, [], 'held until the end of the burst');
  await tick();
  assert.deepEqual(k.submitted, ['first\nsecond\nthird']);
});

test('pasted lines stay one message: a Return followed by more input in the same burst is a line break', async () => {
  const k = keyboard();
  k.typeText('Fix this:\rline two\rline three');   // one burst, as a paste arrives
  await tick();
  assert.deepEqual(k.submitted, []);
  assert.equal(k.line.line, 'Fix this:\nline two\nline three');
  k.press('\r', { name: 'return' });               // then a real Enter
  await tick();
  assert.deepEqual(k.submitted, ['Fix this:\nline two\nline three']);
});

test('bracketed paste and CR LF line endings give one line break each', async () => {
  const k = keyboard();
  k.press(undefined, { name: 'paste-start' });
  for (const ch of 'a\r\nb\rc') { ch === '\r' ? k.press('\r', { name: 'return' }) : ch === '\n' ? k.press('\n', { name: 'enter' }) : k.press(ch); }
  k.press(undefined, { name: 'paste-end' });
  await tick();
  assert.equal(k.line.line, 'a\nb\nc');
  assert.deepEqual(k.submitted, []);
  // A terminal that sends CR LF for one Enter press still sends once.
  k.press('\r', { name: 'return' }); k.press('\n', { name: 'enter' });
  await tick();
  assert.deepEqual(k.submitted, ['a\nb\nc']);
});

test('a handler that consumes a key keeps it from readline', async () => {
  const k = keyboard();
  k.router.use((text) => text === '?');
  k.typeText('a?b');
  assert.equal(k.line.line, 'ab');
  k.router.dispose();
  k.typeText('?');
  assert.equal(k.line.line, 'ab?', 'after dispose keys go straight to readline');
});

test('up and down move between the lines of a multi-line message', () => {
  const line = { line: 'abc\nde\nfghij', cursor: 10 };   // in "fghij", column 3
  assert.equal(m.moveVertical(line, -1), true);
  assert.equal(line.cursor, 6, 'end of "de" (column clamped)');
  assert.equal(m.moveVertical(line, -1), true);
  assert.equal(line.cursor, 2);
  assert.equal(m.moveVertical(line, -1), false, 'first line: history takes over');
  assert.equal(m.moveVertical({ line: 'one line', cursor: 3 }, 1), false);
});

test('suggestions: commands at the start of the line, @agents and @files at the cursor', () => {
  const sources = {
    commands: [{ name: '/model', description: 'Choose the AI model' }, { name: '/mode', description: 'Switch mode' },
      { name: '/plan', description: 'Plan a task', arg: 'What?' }, { name: '/review', description: 'Review', arg: 'What?' }, { name: '/resume', description: 'Resume' }],
    agents: ['reviewer'],
    files: (fragment) => ['src/app.js', 'src/api.ts', 'README.md'].filter(f => f.toLowerCase().includes(fragment.toLowerCase())),
  };
  const commands = m.suggest('/mo', 3, sources);
  assert.equal(commands.kind, 'command');
  assert.deepEqual(commands.items.map(i => i.label), ['/model', '/mode']);
  assert.deepEqual(m.suggest('/re', 3, sources).items.map(i => i.label), ['/review', '/resume']);
  const plan = m.suggest('/pl', 3, sources);
  assert.deepEqual(m.applySuggestion('/pl', plan.items[0], plan), { line: '/plan ', cursor: 6 }, 'a command that needs a task leaves room for it');
  assert.equal(plan.items[0].submit, false);
  assert.equal(m.suggest('/model x', 8, sources), undefined, 'not once the command has an argument');
  const files = m.suggest('look at @ap', 11, sources);
  assert.equal(files.kind, 'mention');
  assert.deepEqual(files.items.map(i => i.insert), ['@src/app.js ', '@src/api.ts ']);
  assert.deepEqual(m.applySuggestion('look at @ap', files.items[0], files), { line: 'look at @src/app.js ', cursor: 20 });
  assert.equal(m.suggest('look at @rev', 12, sources).items[0].label, '@reviewer');
  assert.equal(m.suggest('mail me@example', 15, sources), undefined, 'an @ inside a word is not a mention');
});

test('the input box wraps long input, keeps line breaks and scrolls to the cursor', () => {
  const p = m.painter(false);
  const empty = m.layoutInput('', 0, '❯ ', 30, 5, p, 'Ask Codico');
  assert.deepEqual(empty.rows, ['❯ Ask Codico']);
  const wrapped = m.layoutInput('a'.repeat(40), 40, '❯ ', 22, 5, p);   // 20 columns of room
  assert.deepEqual(wrapped.rows, ['❯ ' + 'a'.repeat(20), '  ' + 'a'.repeat(20), '  ']);
  assert.deepEqual([wrapped.cursorRow, wrapped.cursorColumn], [2, 2], 'the cursor past a full row starts the next one');
  const multi = m.layoutInput('one\ntwo\nthree', 5, '❯ ', 30, 5, p);
  assert.deepEqual(multi.rows, ['❯ one', '  two', '  three']);
  assert.deepEqual([multi.cursorRow, multi.cursorColumn], [1, 3]);
  const tall = m.layoutInput(['1', '2', '3', '4', '5', '6'].join('\n'), 11, '❯ ', 30, 3, p);   // cursor on "6"
  assert.equal(tall.rows.length, 3);
  assert.match(tall.rows[0], /^… 4$/, 'hidden rows above are marked');
  assert.equal(tall.cursorRow, 2);
});

test('tables are drawn as aligned grids that fit the width', () => {
  let out = '';
  const stream = new m.MarkdownStream(m.painter(false), () => 40, t => { out += t; }, new Set());
  stream.push('Functions:\n| Name | What it does |\n|---|---|\n| greet | returns a greeting for a name |\n| add | adds two numbers |\nAfter.\n');
  stream.end();
  const lines = out.split('\n').filter(Boolean);
  const grid = lines.filter(l => /^[┌│├└]/.test(l));
  assert.equal(grid.length, 6, 'top, header, separator, two rows, bottom');
  assert.ok(new Set(grid.map(l => [...l].length)).size === 1, 'every grid line has the same width');
  assert.ok(grid.every(l => [...l].length <= 38), 'fits the width');
  assert.match(grid[1], /│ Name +│ What it does/);
  assert.equal(lines[lines.length - 1], 'After.');
  assert.deepEqual(m.hardWrap('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
});

test('a file change carries its diff, and the transcript shows counts and the changed lines', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-ux-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'app.js'), "function greet(name) {\n  return 'Hi ' + name;\n}\n");
  let step = 0;
  const events = [];
  const agent = new m.StandaloneAgent({
    cwd, model: 'mock', permissions: 'edits', approve: async () => true, onEvent: e => events.push(e),
    stream: async function* () {
      step++;
      if (step === 1) { yield { type: 'native_tool', call: { id: 'e1', name: 'edit_file', arguments: { filepath: 'app.js', old_str: "'Hi '", new_str: "'Hello, '" } } }; return; }
      if (step === 2) { yield { type: 'native_tool', call: { id: 'w1', name: 'write_file', arguments: { filepath: 'notes.md', content: 'one\ntwo\n' } } }; return; }
      yield { type: 'content', text: 'Done.' };
    },
  });
  await agent.run('change the greeting and add notes');
  const results = events.filter(e => e.type === 'toolResult');
  assert.deepEqual({ added: results[0].diff.added, removed: results[0].diff.removed, created: results[0].diff.created }, { added: 1, removed: 1, created: false });
  assert.match(results[0].diff.text, /^-  return 'Hi ' \+ name;$/m);
  assert.deepEqual({ added: results[1].diff.added, created: results[1].diff.created }, { added: 2, created: true });

  let out = '';
  const sink = { write: s => { out += s; }, isTTY: false, columns: 100 };
  const r = new m.TranscriptRenderer(sink, sink, m.painter(false), new Set());
  r.beginTurn();
  for (const e of events) { r.handle(e); }
  assert.match(out, /Updated app\.js · \+1 −1/);
  assert.match(out, /-  return 'Hi ' \+ name;\n.*\+  return 'Hello, ' \+ name;/);
  assert.match(out, /Created notes\.md · 2 lines/);
});

test('results of tools run together name their tool when they arrive out of order', () => {
  let out = '';
  const sink = { write: s => { out += s; }, isTTY: false, columns: 100 };
  const r = new m.TranscriptRenderer(sink, sink, m.painter(false), new Set());
  r.beginTurn();
  r.handle({ type: 'toolStart', callId: 'a', tool: 'find_files', text: 'app.js' });
  r.handle({ type: 'toolStart', callId: 'b', tool: 'search_files', text: 'Hi' });
  r.handle({ type: 'toolResult', callId: 'a', argument: 'app.js', tool: 'find_files', text: 'app.js', ok: true });
  r.handle({ type: 'toolResult', callId: 'b', argument: 'Hi', tool: 'search_files', text: 'app.js:2: Hi', ok: true });
  assert.match(out, /Find\(app\.js\): 1 match/);
  assert.match(out, /⎿  1 result|`-  1 result/);
});

test('the status line facts: git branch and a short model name', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-git-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/login\n');
  fs.mkdirSync(path.join(repo, 'src'));
  assert.equal(m.gitBranch(path.join(repo, 'src')), 'feature/login', 'found from a subfolder');
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), '0123456789abcdef\n');
  assert.equal(m.gitBranch(repo), '0123456', 'detached: the short commit');
  assert.equal(m.shortModel('ollama/qwen3.8-flash-next-iq3_s'), 'qwen3.8-flash-next-iq3_s');
  assert.equal(m.shortModel('direct:anthropic/claude-sonnet-5-5'), 'claude-sonnet-5-5');
});

test('a search that finds nothing says so, instead of counting its message as a match', () => {
  assert.equal(m.summarizeResult('find_files', 'No files found', true).summary, 'No matches');
  assert.equal(m.summarizeResult('find_files', 'a.js\nb.js', true).summary, '2 matches');
  assert.equal(m.summarizeResult('list_directory', 'No files found', true).summary, 'Empty');
});
