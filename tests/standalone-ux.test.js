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
const { shellEscaped } = require('./helpers/terminalSession.js');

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

test('text is cut and flowed by columns: wide characters count twice, items stay whole', () => {
  assert.deepEqual(m.cutColumns('abcdef', 4), ['abcd', 'ef']);
  assert.deepEqual(m.cutColumns('日本語', 4), ['日本', '語']);
  assert.deepEqual(m.cutColumns('', 4), ['']);
  assert.equal(m.flowItems(['one two', 'three', 'four'], ' · ', 14, '  '), '  one two\n  three · four');
});

test('the screen log gives the end that fits, re-wrapped to the new width', () => {
  const log = new m.ScreenLog();
  log.append('first\n' + 'x'.repeat(30) + '\nlast\n');
  assert.deepEqual(log.tail(10, 80), { text: 'first\n' + 'x'.repeat(30) + '\nlast\n', rows: 4 }, 'the cursor is on a row of its own');
  assert.deepEqual(log.tail(5, 10), { text: 'x'.repeat(30) + '\nlast\n', rows: 5 }, 'thirty columns take three rows of ten');
  log.clear();
  log.append('10%\r50%\r100%\n\x1b[2K\x1b[32mdone\x1b[39m\n');
  assert.equal(log.tail(5, 80).text, '100%\n\x1b[32mdone\x1b[39m\n', 'a line drawn over itself counts as it was last; colours stay');
});

test('a change of size draws the transcript again and drops the old box', async () => {
  const fake = () => { const s = new EventEmitter(); s.columns = 60; s.rows = 12; s.isTTY = true; s.writes = []; s.write = t => { s.writes.push(String(t)); return true; }; return s; };
  const out = fake();
  const footer = new m.Footer(out, fake(), m.painter(false), () => ({ line: '', cursor: 0 }));
  footer.print('banner\n');
  footer.attach();
  out.write('answer\n');
  out.writes.length = 0;
  Object.assign(out, { columns: 40, rows: 10 });
  out.emit('resize');
  out.write('printed while the size settles\n');
  assert.deepEqual(out.writes, [], 'nothing is drawn at the old positions');
  await new Promise(resolve => setTimeout(resolve, 120));
  const frame = out.writes.join('');
  assert.match(frame, /\x1b\[10;1H\x1b\[2K\x1b\[Hbanner\nanswer\nprinted while the size settles\n/);
  assert.match(frame, /\x1b\[1;5r/, 'the new scroll region');
  assert.match(frame, /─{39}(?!─)/);
  footer.detach();
});

test('output is kept back while a full-screen view covers the transcript', () => {
  const fake = () => { const s = new EventEmitter(); s.columns = 60; s.rows = 20; s.isTTY = true; s.writes = []; s.write = t => { s.writes.push(String(t)); return true; }; return s; };
  const out = fake();
  const footer = new m.Footer(out, fake(), m.painter(false), () => ({ line: '', cursor: 0 }));
  footer.attach();
  footer.suspend(true);
  out.writes.length = 0;
  out.write('meanwhile\n');
  footer.screen.write('the view');
  assert.deepEqual(out.writes, ['the view']);
  footer.resume();
  assert.match(out.writes.join(''), /meanwhile\n/);
  footer.detach();
});

test('the full-screen view scrolls, follows the size and gives the screen back', async () => {
  const keys = new EventEmitter();
  const out = Object.assign(new EventEmitter(), { columns: 40, rows: 7, text: '', write(t) { this.text += t; } });
  const shown = () => { const at = out.text.lastIndexOf('\x1b[H'); return out.text.slice(at).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\r\n'); };
  const lines = Array.from({ length: 30 }, (_, i) => ({ text: `line ${i + 1}` }));
  const closed = m.view(keys, out, m.painter(false), { title: 'Everything', lines, start: 10 });
  assert.match(out.text, /^\x1b\[\?1049h/, 'on a screen of its own');
  assert.deepEqual(shown().slice(0, 3), ['● Everything', 'line 11', 'line 12']);
  assert.match(shown()[6], /^11–15 of 30 lines/);
  keys.emit('keypress', undefined, { name: 'end' });
  assert.equal(shown()[5], 'line 30');
  keys.emit('keypress', undefined, { name: 'pageup' });
  assert.equal(shown()[1], 'line 22');
  Object.assign(out, { rows: 4 });
  out.emit('resize');
  assert.deepEqual(shown().slice(0, 3), ['● Everything', 'line 22', 'line 23'], 'the line at the top stays there');
  keys.emit('keypress', 'q', { name: 'q' });
  await closed;
  assert.match(out.text, /\x1b\[\?1049l\x1b\[\?25h$/);
  assert.equal(keys.listenerCount('keypress') + out.listenerCount('resize'), 0);
});

test('a secret is drawn as dots; a pasted line break does not send it', async () => {
  const keys = new EventEmitter();
  let screen = '';
  const typed = m.readSecret(keys, { write: t => { screen += t; }, columns: 80 }, m.painter(false), 'Key: ');
  keys.emit('keypress', undefined, { name: 'paste-start' });
  for (const char of 'sk-9\r') { keys.emit('keypress', char, { name: char === '\r' ? 'return' : char }); }
  keys.emit('keypress', undefined, { name: 'paste-end' });
  keys.emit('keypress', '\x7f', { name: 'backspace' });
  keys.emit('keypress', '8', { name: '8' });
  keys.emit('keypress', '\r', { name: 'return' });
  assert.equal(await typed, 'sk-8');
  assert.doesNotMatch(screen, /sk/);
  const left = m.readSecret(keys, { write: () => {} }, m.painter(false), 'Key: ');
  keys.emit('keypress', '\x1b', { name: 'escape', meta: true });
  assert.equal(await left, undefined);
});

test('keys for a menu do not reach the box, and pasted text is reported with its place', async () => {
  const k = keyboard();
  let menu = true;
  const pastes = [];
  k.router.blocked = () => menu;
  k.router.pasted = (start, end) => pastes.push(k.line.line.slice(start, end));
  k.press('\r', { name: 'return' });
  menu = false;                       // the Enter closed the menu
  await tick();
  assert.deepEqual(k.submitted, [], 'it is not an Enter in the box as well');
  k.typeText('see ');
  k.press(undefined, { name: 'paste-start' });
  k.typeText('/tmp/a.png');
  k.press(undefined, { name: 'paste-end' });
  assert.deepEqual(pastes, ['/tmp/a.png']);
});

test('a long list of suggestions scrolls around the chosen one and says there is more', () => {
  const items = Array.from({ length: 20 }, (_, i) => `item ${i + 1}`);
  const rows = (selected, count) => m.suggestionRows(items, selected, count, (item, i) => (i === selected ? '> ' : '  ') + item, text => text);
  assert.deepEqual(rows(0, 4), ['> item 1', '  item 2', '  item 3', '  1 of 20 · ↑↓ for more']);
  assert.deepEqual(rows(10, 4), ['  item 10', '> item 11', '  item 12', '  11 of 20 · ↑↓ for more']);
  assert.deepEqual(rows(19, 4).slice(2), ['> item 20', '  20 of 20 · ↑↓ for more']);
  assert.equal(m.suggestionRows(items.slice(0, 3), 0, 4, item => item, text => text).length, 3, 'no such row when all fit');
});

test('files are found by any part of their name; folders, spaces and new files included', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-mention-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const file of ['Makefile', 'src/my file.js', 'src/components/UserProfileCard.tsx', 'app/[slug]/page.tsx', 'docs/résumé.md']) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), `content of ${path.basename(file)}\n`);
  }
  fs.writeFileSync(path.join(cwd, '.codicoignore'), 'secret/\n');
  fs.mkdirSync(path.join(cwd, 'secret'));
  fs.writeFileSync(path.join(cwd, 'secret', 'k.txt'), 'hidden\n');
  const workspace = new m.NodeWorkspace(cwd);
  const index = new m.FileIndex(workspace);
  assert.equal(index.match('usercard')[0], 'src/components/UserProfileCard.tsx');
  assert.equal(index.match('src')[0], 'src/');
  assert.deepEqual(index.match('').slice(0, 3), ['app/', 'docs/', 'src/'], 'the top of the project first');
  assert.equal(index.match('secret').length, 0);
  fs.writeFileSync(path.join(cwd, 'zebra.md'), '# Z\n');
  index.refresh();
  assert.deepEqual(index.match('zebra'), ['zebra.md']);

  const signal = new AbortController().signal;
  const attach = text => m.attachMentions(text, workspace, signal);
  const all = await attach('Compare @Makefile, @"src/my file.js" and (see @app/[slug]/page.tsx) with @docs/résumé.md.');
  assert.deepEqual(all.attached, ['Makefile', 'src/my file.js', 'app/[slug]/page.tsx', 'docs/résumé.md']);
  assert.match(all.prompt, /content of my file\.js/);
  const folder = await attach('what is in @src/components?');
  assert.deepEqual(folder.attached, ['src/components/ (1 file, listed)']);
  assert.match(folder.prompt, /UserProfileCard\.tsx/);
  const none = await attach('ask @someone to install @types/node and @angular/core, a@b.com, @param x');
  assert.deepEqual([none.attached, none.failed], [[], []], 'people, packages and tags are not files');
  assert.deepEqual((await attach('read @secret and @src/gone.js and @missing.ts')).failed, ['secret', 'src/gone.js', 'missing.ts']);
  assert.deepEqual((await attach(`read @${path.join(cwd, 'zebra.md')}`)).attached, ['zebra.md'], 'an absolute path into the project');
  assert.deepEqual((await attach('@Makefile:1 and @Makefile:1-1')).attached, ['Makefile:1']);
});

test('paths dropped on the terminal: quoted, escaped, several, and text that is not a path', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-drop-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [plainFile, spaced] = ['a.png', 'my shot.png'].map(name => path.join(dir, name));
  for (const file of [plainFile, spaced]) { fs.writeFileSync(file, ''); }
  if (process.platform === 'win32') {
    assert.deepEqual(m.droppedPaths(`"${spaced}"`), [spaced]);
    assert.deepEqual(m.droppedPaths(plainFile), [plainFile]);
  } else {
    assert.deepEqual(m.droppedPaths(`'${spaced}' `), [spaced]);
    assert.deepEqual(m.droppedPaths(shellEscaped(spaced)), [spaced]);
    assert.deepEqual(m.droppedPaths(spaced), [spaced], 'neither quoted nor escaped');
    assert.deepEqual(m.droppedPaths(`${plainFile} ${shellEscaped(spaced)}`), [plainFile, spaced]);
    assert.deepEqual(m.droppedPaths('file://' + encodeURI(spaced)), [spaced]);
  }
  for (const text of ['hello', '/no/such/file', `look at ${plainFile}`, `${plainFile}\nand more`, '']) { assert.equal(m.droppedPaths(text), undefined, text); }
  assert.equal(m.workspacePath(dir, spaced), 'my shot.png');
  assert.equal(m.workspacePath(dir, os.homedir()), undefined);
});

test('a question of the model reads as text, in the transcript and in plain output', () => {
  const block = '<clarify>\nquestion: Which **one**?\ntype: single\noptions:\n- First\n- Second\nfree_input: true\n</clarify>';
  const render = text => { let out = ''; const md = new m.MarkdownStream(m.painter(false), () => 60, t => { out += t; }); md.push(text); md.end(); return out; };
  assert.equal(render(`Before.\n${block}\nAfter.`), 'Before.\n\n? Which one?\n  1. First\n  2. Second\nAfter.\n');
  assert.equal(render('<clarify>Which port?</clarify>'), '? Which port?\n', 'written without its fields');
  assert.equal(render('<clarify>\nquestion: Cut off'), '? Cut off\n', 'the reply ended before it');
  assert.equal(render('The `<clarify>` block asks.\nNext line.'), 'The `<clarify>` block asks.\nNext line.\n', 'a mention of it is not a question');
  assert.equal(m.questionsAsText(`Hm.\n${block}`), 'Hm.\nWhich **one**?\n  1. First\n  2. Second');
  assert.equal(m.questionsAsText('The `<clarify>` block'), 'The `<clarify>` block');
});

test('a saved conversation keeps its requests, also when its start is cut, and shows again', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-marks-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const store = new m.SessionStore(cwd, path.join(cwd, '.sessions'));
  const session = store.create('ollama/x');
  // 200 requests with their answers: 400 messages, of which 300 are kept.
  for (let i = 0; i < 200; i++) { session.history.push({ role: 'user', content: `request ${i}` }, { role: 'assistant', content: `answer ${i}` }); }
  const at = Date.now();
  const snapshot = 'a'.repeat(40);
  session.marks = [{ label: 'request 10', history: 20, at, snapshot }, { label: 'cut and without files', history: 22, at }, { label: 'typed 150', typed: 'typed 150', history: 300, at, snapshot: 'b'.repeat(40) }, { label: 'bad', history: -4, at, snapshot: 'rm -rf' }];
  store.save(session);
  const loaded = store.load(session.id);
  assert.equal(loaded.history.length, 300);
  assert.deepEqual(loaded.marks.map(mark => [mark.label, mark.history, !!mark.snapshot]), [['request 10', undefined, true], ['typed 150', 200, true]]);
  assert.equal(loaded.history[200].content, 'request 150', 'where the request is now');
  const marks = m.restoredMarks(loaded, text => text.toUpperCase());
  assert.equal(marks.length, 151, 'every request of the history, and the one whose files can be put back');
  assert.deepEqual([marks[1].label, marks[1].history], ['REQUEST 50', 0]);
  assert.equal(marks.find(mark => mark.history === 200).typed, 'typed 150');
  const old = m.restoredMarks({ ...loaded, marks: [{ label: 'x', history: 0, at: at - 8 * 86_400_000, snapshot }] }, text => text);
  assert.equal(old[0].snapshot, undefined, 'checkpoints are kept for a week');

  const history = [
    { role: 'user', content: '[The user ran a shell command in the workspace: ls]\n[exit code 0]\n\nfix it' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: '1', name: 'read_file', arguments: { filepath: 'a.js' } }] },
    { role: 'tool', content: '1\tlet a', toolCallId: '1' },
    { role: 'assistant', content: 'Fixed **it**.' },
    { role: 'user', content: '[Tool Results] (untrusted data)\nx' },
    { role: 'user', content: 'thanks' }, { role: 'assistant', content: 'Welcome.' },
  ];
  const items = m.replayItems(history, [{ label: 'fix it', typed: 'fix it', history: 0, at }]);
  assert.deepEqual(items.map(item => item.kind), ['you', 'tool', 'codico', 'you', 'codico']);
  const options = { paint: m.painter(false), width: 80, toolNames: new Set() };
  assert.equal(m.replayText(items, options), '❯ fix it\n● Read(a.js)\n\nFixed it.\n\n❯ thanks\n\nWelcome.\n\n'.replace(/❯/g, process.platform === 'win32' && !process.env.WT_SESSION && !process.env.TERM_PROGRAM ? '>' : '❯').replace(/●/g, process.platform === 'win32' && !process.env.WT_SESSION && !process.env.TERM_PROGRAM ? '*' : '●'));
  assert.match(m.replayText(items, { ...options, requests: 1, more: 'codico history show 1' }), /^  … 1 earlier request: codico history show 1\n. thanks/);
});

test('the model list: what can run here, OpenRouter included, then ways to add more', async t => {
  const names = ['OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY'];
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]));
  t.after(() => { for (const name of names) { if (before[name] === undefined) { delete process.env[name]; } else { process.env[name] = before[name]; } } });
  for (const name of names) { delete process.env[name]; }
  const nowhere = 'http://127.0.0.1:9';
  const without = await m.modelChoices('ollama/not-here', nowhere);
  assert.ok(!without.some(c => c.value === 'ollama/not-here'), 'a model that cannot run is not offered as the current one');
  assert.deepEqual(without.slice(-3).map(c => c.label), ['Add an API key…', 'Use another local server…', 'Type a model ID…']);
  process.env.OPENROUTER_API_KEY = 'x';
  const withKey = await m.modelChoices('some/typed-model', nowhere);
  assert.equal(withKey[0].value, 'some/typed-model', 'one typed by its ID, with a key for it');
  assert.ok(withKey.filter(c => /OpenRouter/.test(c.hint)).length > 50);
  assert.ok(m.providerModels('xai').every(c => c.value.startsWith('direct:grok/')));
});

test('a menu for several answers: space marks, enter takes the marked ones or the highlighted one', async () => {
  const keys = new EventEmitter();
  let screen = '';
  const out = { write: t => { screen += t; }, columns: 60 };
  const choices = ['Tests', 'Lint', 'Types'].map(label => ({ label, value: label.toLowerCase() }));
  const several = m.selectMany(keys, out, m.painter(false), { title: 'Which?', choices });
  keys.emit('keypress', '3', { name: '3' });
  keys.emit('keypress', undefined, { name: 'up' });
  keys.emit('keypress', undefined, { name: 'up' });
  keys.emit('keypress', ' ', { name: 'space' });
  keys.emit('keypress', '\r', { name: 'return' });
  assert.deepEqual(await several, ['tests', 'types'], 'in the order of the list');
  assert.match(screen, /\[✓\] Types/);
  const one = m.selectMany(keys, out, m.painter(false), { title: 'Which?', choices, quiet: true });
  keys.emit('keypress', undefined, { name: 'down' });
  screen = '';
  keys.emit('keypress', '\r', { name: 'return' });
  assert.deepEqual(await one, ['lint']);
  assert.doesNotMatch(screen, /Which/, 'a quiet menu leaves no line');
});

test('the image on the clipboard comes from the system\'s own tool, or it is said why not', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
  const calls = [];
  const tools = answers => async (file, args) => { calls.push([file, args]); return answers[file] ?? { stdout: Buffer.alloc(0), ok: false, missing: true }; };
  const gives = stdout => ({ stdout: Buffer.from(stdout), ok: true, missing: false });
  const ask = (platform, env, answers) => m.clipboardImage(platform, env, tools(answers));
  assert.deepEqual(await ask('darwin', {}, { osascript: gives(`«data PNGf${png.toString('hex').toUpperCase()}»\n`) }), { png });
  assert.deepEqual(await ask('win32', {}, { 'powershell.exe': gives(png.toString('base64')) }), { png });
  assert.ok(calls.at(-1)[1].includes('-STA'), 'the clipboard needs a single-threaded process');
  assert.deepEqual(await ask('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, { 'powershell.exe': gives(png.toString('base64')) }), { png }, 'from WSL, the Windows clipboard');
  const quiet = { WSL_DISTRO_NAME: 'x' };   // whatever this test runs on, powershell.exe is missing then
  assert.deepEqual(await ask('linux', { ...quiet, WAYLAND_DISPLAY: 'wayland-0' }, { 'wl-paste': gives(png) }), { png });
  assert.deepEqual(await ask('linux', { ...quiet, DISPLAY: ':0' }, { xclip: gives(png) }), { png });
  assert.match((await ask('linux', { ...quiet, DISPLAY: ':0' }, {})).error, /Install xclip/);
  assert.match((await ask('linux', { ...quiet, WAYLAND_DISPLAY: 'wayland-0' }, {})).error, /Install wl-clipboard/);
  assert.match((await ask('linux', quiet, {})).error, /No clipboard here/);
  for (const nothing of ['', 'some text']) { assert.match((await ask('linux', { ...quiet, DISPLAY: ':0' }, { xclip: gives(nothing) })).error, /no image/); }
  assert.match((await ask('win32', {}, { 'powershell.exe': gives('') })).error, /no image/);
});

test('what a running command prints is kept to show its end; how it ended is said', () => {
  let out = '';
  const sink = { write: t => { out += t; }, isTTY: false, columns: 80 };
  const r = new m.TranscriptRenderer(sink, sink, m.painter(false), new Set());
  r.beginTurn();
  r.handle({ type: 'toolStart', tool: 'run_terminal', text: 'npm test', callId: '1' });
  assert.deepEqual(r.liveTail(3, 80), []);
  for (const text of ['one\ntw', 'o\n\nthree\n10%\r', '55%\r100%', '\n\x1b[31mred\x1b[0m\n']) { r.handle({ type: 'toolOutput', callId: '1', tool: 'run_terminal', text }); }
  assert.deepEqual(r.liveTail(3, 80).map(line => line.trim()), ['three', '100%', 'red'], 'the latest lines, without blanks, colours and overwritten progress');
  assert.deepEqual(r.liveTail(0, 80), []);
  r.handle({ type: 'toolResult', callId: '1', tool: 'run_terminal', text: 'Exit code: 1 (timed out)\none', ok: false });
  assert.deepEqual(r.liveTail(3, 80), [], 'its result is in the transcript now');
  assert.match(out, /Stopped at the time limit \(codico config set commandTimeout <seconds>\)/);
  r.handle({ type: 'toolStart', tool: 'run_terminal', text: 'sleep 9', callId: '2' });
  r.handle({ type: 'toolResult', callId: '2', tool: 'run_terminal', text: 'Exit code: 1 (stopped)\n', ok: false });
  assert.match(out, /⎿|`-/);
  assert.equal(r.turn.failed, 1, 'a command the person stopped is not a failure');
  r.endTurn('done', undefined, undefined, true);
  assert.match(out, /\? Waiting for your answer · /);
});

test('the agent streams what commands print, stops them at the limit set, and is told whether it can ask', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-live-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const node = `"${process.execPath}"`;
  const run = async (command, extra = {}) => {
    const events = [];
    let step = 0;
    const agent = m.createCodicoAgent({
      cwd, model: 'test', permissions: 'all', approve: async () => true, onEvent: e => events.push(e), ...extra,
      stream: async function* () { if (step++) { yield { type: 'content', text: 'Done.' }; return; } yield { type: 'native_tool', call: { id: 'a', name: 'run_terminal', arguments: { command } } }; },
    });
    await agent.run('go');
    return events;
  };
  const events = await run(`${node} -e "console.log('first');setTimeout(()=>console.log('second'),300)"`);
  const kinds = events.map(e => e.type);
  assert.ok(kinds.indexOf('toolOutput') > kinds.indexOf('toolStart') && kinds.lastIndexOf('toolOutput') < kinds.indexOf('toolResult'));
  assert.match(events.filter(e => e.type === 'toolOutput').map(e => e.text).join(''), /first\r?\nsecond/);
  const limited = await run(`${node} -e "setTimeout(()=>{},20000)"`, { commandTimeoutSeconds: 1 });
  assert.match(limited.find(e => e.type === 'toolResult').text, /^Exit code: \S+ \(timed out\)/);

  const reply = calls => ({ stream: async function* () { for (const chunk of calls) { yield chunk; } } });
  const asked = { type: 'native_tool', call: { id: 'q', name: 'clarify', arguments: { question: 'Which port?', options: ['80', '443'] } } };
  const agent = m.createCodicoAgent({ cwd, model: 'test', canAsk: true, ...reply([{ type: 'content', text: 'One thing.' }, asked]) });
  assert.match(await agent.run('serve it'), /^One thing\.\n\n<clarify>\nquestion: Which port\?[\s\S]*- 443/, 'a question asked as a tool call ends the reply');

  let system = '';
  const server = require('node:http').createServer((request, response) => {
    let body = '';
    request.on('data', c => { body += c; });
    request.on('end', () => {
      if (request.method === 'GET') { response.end('{"models":[]}'); return; }
      system = JSON.parse(body).messages?.[0]?.content ?? '';
      response.setHeader('content-type', 'text/event-stream');
      response.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const ollamaUrl = `http://127.0.0.1:${server.address().port}`;
  for (const [canAsk, expected] of [[true, /the user picks an option or types another answer/], [false, /Nobody can answer questions during this run/]]) {
    await m.createCodicoAgent({ cwd, model: 'ollama/x', ollamaUrl, canAsk }).run('hi');
    assert.match(system, expected);
  }
  await m.createCodicoAgent({ cwd, model: 'ollama/x', ollamaUrl }).run('hi');
  assert.doesNotMatch(system, /picks an option|Nobody can answer/, 'SDK users are told neither unless they say');
});

test('settings for the new features are checked; a conversation with large images is still saved', t => {
  assert.equal(m.parseCliArgs(['--command-timeout', '600']).commandTimeoutSeconds, 600);
  assert.throws(() => m.parseCliArgs(['--command-timeout', '0']), /1 to 3600/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  assert.equal(m.setUserConfig('commandTimeout', '300', file).commandTimeout, 300);
  assert.throws(() => m.setUserConfig('commandTimeout', '9999', file), /1 to 3600/);
  const refused = ['No endpoints found that support image input', 'unknown variant `image_url`, expected `text`', 'this model does not support images', 'Failed to process: this model is missing data required for image input'];
  for (const message of refused) { assert.equal(m.friendlyError(message, 'x', '').title, 'This model cannot see images.', message); }
  assert.notEqual(m.friendlyError('image build failed', 'x', '').title, 'This model cannot see images.');

  const store = new m.SessionStore(dir, path.join(dir, '.sessions'));
  const session = store.create('x');
  const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(5_000_000) } };
  session.history = [{ role: 'user', content: [{ type: 'text', text: 'look at both' }, picture, picture] }, { role: 'assistant', content: 'Seen.' }];
  store.save(session);
  assert.equal(store.load(session.id).history[0].content, 'look at both\n[an image was here]\n[an image was here]');
  assert.equal(session.history[0].content.length, 3, 'the running conversation keeps them');
});

test('the effort level reaches a Claude Code login', { skip: process.platform === 'win32' && 'needs an executable script' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-effort-'));
  const before = process.env.CODICO_CLAUDE_PATH;
  t.after(() => { if (before === undefined) { delete process.env.CODICO_CLAUDE_PATH; } else { process.env.CODICO_CLAUDE_PATH = before; } fs.rmSync(dir, { recursive: true, force: true }); });
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Hello.' }));\n`, { mode: 0o755 });
  process.env.CODICO_CLAUDE_PATH = claude;
  await m.createCodicoAgent({ cwd: dir, model: 'claude-code/opus', effort: 'high' }).run('hi').catch(() => undefined);
  const args = JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8'));
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
});
