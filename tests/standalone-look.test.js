'use strict';
// What the CLI looks like and how to move through it: themes, wrapping, keys of one's own, the
// full-screen views (conversation, changes, help), menus, and the welcome screen at any width.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const m = require('../dist/standalone.js');

const plain = m.painter(false);
const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const widths = text => text.split('\n').map(line => m.displayWidth(line));
const tempDir = (t, prefix = 'codico-look-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A full-screen view with keys to press and the screen it shows. */
function open(content, { columns = 81, rows = 12, ...options } = {}) {
  const keys = new EventEmitter();
  const out = Object.assign(new EventEmitter(), { columns, rows, text: '', write(t) { this.text += t; } });
  const closed = m.page(keys, out, plain, content, options);
  return {
    out, keys, closed,
    // eslint-disable-next-line no-control-regex
    screen: () => out.text.slice(out.text.lastIndexOf('\x1b[H')).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\r\n'),
    press(...names) {
      for (const name of names) {
        if (name.length === 1) { keys.emit('keypress', name, { name: /[a-z]/i.test(name) ? name.toLowerCase() : undefined, shift: /[A-Z]/.test(name) }); }
        else { keys.emit('keypress', undefined, { name }); }
      }
    },
    type(text) { for (const char of text) { keys.emit('keypress', char, { name: char }); } },
  };
}

test('every theme is readable on its background, also with 256 colours', () => {
  const grounds = { dark: ['#000000', '#1e1e1e', '#282c34'], light: ['#ffffff', '#fdf6e3'] };
  // The 256-colour palette, as terminals define it.
  const level = i => (i ? 55 + i * 40 : 0);
  const hex = n => '#' + (n >= 232 ? [0, 1, 2].map(() => 8 + (n - 232) * 10) : [Math.floor((n - 16) / 36), Math.floor((n - 16) / 6) % 6, (n - 16) % 6].map(level))
    .map(v => v.toString(16).padStart(2, '0')).join('');
  for (const theme of m.THEMES) {
    for (const [name, color] of Object.entries(theme.colors)) {
      for (const ground of grounds[theme.background]) {
        assert.ok(m.contrast(color, ground) >= 4.5, `${theme.id} ${name} on ${ground}: ${m.contrast(color, ground).toFixed(2)}`);
      }
      assert.ok(m.contrast(hex(m.nearest256(color)), grounds[theme.background][0]) >= 4, `${theme.id} ${name} with 256 colours`);
    }
  }
  assert.equal(new Set(m.THEMES.map(theme => theme.id)).size, m.THEMES.length);
});

test('colours follow the theme at once; an accent of one\'s own replaces the theme\'s', t => {
  const before = process.env.COLORTERM;
  process.env.COLORTERM = 'truecolor';
  t.after(() => { m.setTheme(m.THEMES[0]); m.setAccent(undefined); if (before === undefined) { delete process.env.COLORTERM; } else { process.env.COLORTERM = before; } });
  const p = m.painter(true);
  m.setTheme(m.themeById('codico'));
  assert.equal(p.red('x'), '\x1b[31mx\x1b[39m', 'Codico keeps the terminal\'s own red');
  assert.equal(p.accent('x'), '\x1b[38;2;110;168;254mx\x1b[39m');
  m.setTheme(m.themeById('light'));
  assert.equal(p.accent('x'), '\x1b[38;2;5;80;174mx\x1b[39m');
  m.setAccent('#ff0000');
  assert.equal(p.accent('x'), '\x1b[38;2;255;0;0mx\x1b[39m');
  m.setTheme(m.themeById('plain'));
  assert.equal(p.accent('x') + p.gray('y') + p.red('z'), '\x1b[1mx\x1b[22m\x1b[2my\x1b[22mz', 'no colour in it');
  assert.equal(m.painter(false).accent('x'), 'x');
});

test('the terminal says whether its background is light, by an answer or in COLORFGBG', () => {
  assert.equal(m.backgroundFrom('11;rgb:ffff/ffff/ffff'), 'light');
  assert.equal(m.backgroundFrom('11;rgb:fdfd/f6f6/e3e3'), 'light');
  assert.equal(m.backgroundFrom('11;rgb:1e/1e/1e'), 'dark');
  assert.equal(m.backgroundFrom('11;rgba:0000/0000/0000/ffff'), 'dark');
  assert.equal(m.backgroundFrom('52;c;abc'), undefined);
  assert.deepEqual(['0;15', '15;0', '15;default;0', '12;7', '', undefined].map(m.backgroundFromEnv), ['light', 'dark', 'dark', 'light', undefined, undefined]);
});

test('what the terminal answers is not typed, and is no choice in a menu', async () => {
  const input = new EventEmitter();
  const typed = [];
  input.on('keypress', text => typed.push(text));
  const router = new m.KeyRouter(input, { line: '', cursor: 0 }, () => {});
  const answers = [];
  router.answered = reply => answers.push(reply);
  const seen = [];
  router.source.on('keypress', text => seen.push(text));
  // As Node gives it: the start, then one character after the other.
  const answer = end => { input.emit('keypress', undefined, { sequence: '\x1b]' }); for (const char of '11;rgb:1e1e/1e1e/1e1e') { input.emit('keypress', char, { sequence: char, name: char }); } input.emit('keypress', undefined, { sequence: end }); };
  answer('\x07');
  answer('\x1b\\');
  input.emit('keypress', 'a', { sequence: 'a', name: 'a' });
  assert.deepEqual(answers, ['11;rgb:1e1e/1e1e/1e1e', '11;rgb:1e1e/1e1e/1e1e']);
  assert.deepEqual([typed, seen], [['a'], ['a']]);
  // Alt+] alone sends the same start: what is typed after it still counts.
  input.emit('keypress', undefined, { sequence: '\x1b]' });
  await new Promise(resolve => setTimeout(resolve, 90));
  input.emit('keypress', 'b', { sequence: 'b', name: 'b' });
  assert.deepEqual(typed, ['a', 'b']);
});

test('text wraps at words with its colours, and code anywhere without losing a space', () => {
  const p = m.painter(true);
  assert.deepEqual(m.wrapStyled('one two three four', 9), ['one two', 'three', 'four']);
  assert.deepEqual(m.wrapStyled('a-very-long-word-here', 8), ['a-very-l', 'ong-word', '-here']);
  assert.deepEqual(m.wrapStyled('if (a)  {  return;', 6, '', true).join(''), 'if (a)  {  return;');
  const rows = m.wrapStyled(`${p.red('red words that go on')} plain`, 10);
  assert.deepEqual(rows.map(m.stripAnsi), ['red words', 'that go on', 'plain']);
  assert.match(rows[1], /^\x1b\[31mthat go on\x1b\[39m/, 'the colour goes on in the next row');
  assert.match(rows[0], /\x1b\[0m$/, 'and ends with each');
  const link = m.wrapStyled(m.hyperlink('a link with several words', 'https://example.com/'), 12);
  assert.ok(link.every(row => /^\x1b\]8;;https:\/\/example\.com\/\x07[^\x07]+\x1b\]8;;\x07$/.test(row)), 'each row is the whole link');
  assert.equal(m.wrapNotice('  a notice that is longer than this', 20), '  a notice that is\n  longer than this');
  for (const width of [12, 23, 40]) { assert.ok(Math.max(...widths(m.wrapNotice('  日本語のとても長い文章です and English 混ぜて書く', width))) <= width); }
});

test('keys of one\'s own: saved, taken from the action that had them, and never one needed for typing', t => {
  const file = path.join(tempDir(t), 'deep', 'keys.json');
  const keys = new m.Keymap(file, {});
  const press = (name, extra = {}) => ({ name, sequence: '', ...extra });
  assert.equal(keys.action(press('p', { ctrl: true })), 'palette');
  assert.equal(keys.action(press('enter')), 'newline', 'ctrl+j arrives as a line feed');
  assert.equal(keys.action(press('return', { meta: true })), 'newline');
  assert.equal(keys.action(press('tab', { shift: true })), 'mode');
  assert.equal(keys.action({ name: undefined, meta: true, sequence: '\x1b/' }), 'find', 'alt with a sign has no name');
  assert.equal(keys.action(press('return')), undefined);
  keys.set('find', 'ctrl+r');
  assert.equal(keys.action(press('r', { ctrl: true })), 'find');
  assert.deepEqual(keys.keys('history'), [], 'the search of past input lost its only key');
  assert.equal(keys.action(press('f', { ctrl: true })), undefined);
  const again = new m.Keymap(file);
  assert.equal(again.action(press('r', { ctrl: true })), 'find', 'kept for the next time');
  assert.deepEqual([again.changed('find'), again.changed('output'), again.keys('history')], [true, false, []]);
  again.set('find', undefined);
  assert.equal(again.shown('find'), 'ctrl+f');
  assert.deepEqual(['ctrl+c', 'enter', 'a', 'shift+a', 'ctrl+a', undefined].filter(name => !m.keyProblem(name)), []);
  assert.deepEqual(['ctrl+g', 'alt+x', 'f5', 'shift+tab', 'ctrl+f2', 'alt+/'].filter(name => m.keyProblem(name)), []);
  // A file written by hand with something that cannot be a shortcut: that entry alone is left out.
  fs.writeFileSync(file, JSON.stringify({ palette: 'enter', output: ['CTRL+G'], other: 'x' }));
  const byHand = new m.Keymap(file);
  assert.deepEqual([byHand.shown('palette'), byHand.shown('output')], ['ctrl+p', 'ctrl+g']);
  // VS Code keeps some keys for itself: hints name the others.
  const inCode = new m.Keymap(path.join(tempDir(t), 'none.json'), { TERM_PROGRAM: 'vscode' }, 'linux');
  assert.deepEqual(['palette', 'find', 'newline', 'output'].map(id => inCode.shown(id)), ['alt+p', 'alt+/', 'alt+enter', 'ctrl+o']);
  assert.equal(inCode.action(press('p', { ctrl: true })), 'palette', 'which still work where they arrive');
  assert.equal(new m.Keymap(path.join(tempDir(t), 'none.json'), { TERM_PROGRAM: 'vscode' }, 'darwin').shown('palette'), 'ctrl+p');
  // No action without a key in the usual set, and no key for two.
  const all = m.ACTIONS.flatMap(action => action.keys);
  assert.equal(new Set(all).size, all.length);
  assert.ok(m.ACTIONS.every(action => action.keys.length));
});

test('the full-screen view scrolls, follows the size and gives the screen back', async () => {
  const lines = Array.from({ length: 30 }, (_, i) => ({ text: `line ${i + 1}` }));
  const view = open(m.plainText('● Everything', lines), { columns: 41, rows: 7 });
  assert.match(view.out.text, /^\x1b\[\?1049h/, 'on a screen of its own');
  assert.deepEqual(view.screen().slice(0, 3), ['● Everything', 'line 1', 'line 2']);
  assert.match(view.screen()[6], /^17% · .*esc closes$/);
  view.press('end');
  assert.equal(view.screen()[5], 'line 30');
  view.press('pageup');
  assert.equal(view.screen()[1], 'line 22');
  Object.assign(view.out, { rows: 4 });
  view.out.emit('resize');
  assert.deepEqual(view.screen().slice(0, 3), ['● Everything', 'line 22', 'line 23'], 'the line at the top stays there');
  view.press('q');
  await view.closed;
  assert.match(view.out.text, /\x1b\[\?1049l\x1b\[\?25h$/);
  assert.equal(view.keys.listenerCount('keypress') + view.out.listenerCount('resize'), 0);
  // How to leave is said at any width.
  for (const columns of [21, 30, 50, 80]) {
    const narrow = open(m.plainText('T', lines), { columns, rows: 7 });
    assert.match(narrow.screen()[6], /esc closes$/);
    assert.ok(narrow.screen().every(row => m.displayWidth(row) < columns), `at ${columns} columns`);
    narrow.press('escape');
  }
});

test('searching in a view: typed, next and previous, ended; and it stops with a signal', async () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ text: i % 20 === 7 ? `a Needle at ${i}` : `line ${i}` }));
  const view = open(m.plainText('T', lines));
  view.press('/');
  view.type('needlex');
  view.press('backspace', 'return');
  assert.match(view.screen()[11], /^"needle" 1 of 3 · n N/);
  assert.equal(view.screen()[2], 'a Needle at 7');
  view.press('n');
  assert.equal(view.screen()[2], 'a Needle at 27');
  view.press('n', 'n');
  assert.match(view.screen()[11], /1 of 3/, 'around to the first');
  view.press('N');
  assert.match(view.screen()[11], /3 of 3/);
  view.press('escape');
  assert.match(view.screen()[11], /\/ search/, 'the first esc ends the search only');
  view.press('/');
  view.type('nothing like it');
  view.press('return');
  assert.match(view.screen()[11], /not found/);
  view.press('escape', 'escape');
  await view.closed;
  const controller = new AbortController();
  const stopped = open(m.plainText('T', lines), { signal: controller.signal });
  controller.abort();
  await stopped.closed;
  assert.equal(stopped.keys.listenerCount('keypress'), 0);
});

const step = (title, output, extra = {}) => ({ kind: 'step', title, summary: `${output.split('\n').length} lines`, output, diff: false, failed: false, ...extra });

test('the conversation: steps open and fold, a search opens what holds the text, and it can be copied', () => {
  const blocks = [{ kind: 'you', text: 'first question', place: 0 }, step('Read(a.txt)', 'alpha\nbeta'), step('Bash(make)', 'gamma\ndelta', { failed: true }),
    { kind: 'codico', text: 'The **answer**.' }, { kind: 'you', text: 'second question', place: 5 }, { kind: 'codico', text: 'Another one.' }];
  const copied = [];
  const view = open(m.conversationView({ blocks, version: 0 }, { paint: plain, toolNames: new Set(), copy: text => copied.push(text) }), { rows: 24 });
  assert.match(view.screen()[0], /2 requests · 2 steps/);
  const folded = view.screen().join('\n');
  assert.match(folded, /[❯>] first question\n\n [▸+] \S+ Read\(a\.txt\)  2 lines\n [▸+] \S+ Bash\(make\)  2 lines\n\nThe answer\.\n\n[❯>] second question/);
  assert.doesNotMatch(folded, /alpha|gamma/);
  view.press('return');
  assert.match(view.screen()[23], /tab goes to a step/);
  view.press('tab', 'tab', 'return');
  assert.match(view.screen().join('\n'), /[▌>][▾-] \S+ Bash\(make\) {2}2 lines\n {5}gamma\n {5}delta/);
  view.press('c');
  view.press('return', '/');
  view.type('BETA');
  view.press('return');
  assert.match(view.screen().join('\n'), /[▾-] \S+ Read\(a\.txt\) {2}2 lines\n {5}alpha\n {5}beta/, 'the step with the text is open now');
  view.press('escape', 'a');
  assert.match(view.screen().join('\n'), /alpha[\s\S]*gamma/);
  assert.deepEqual(copied, ['gamma\ndelta']);
  view.press('escape');
});

test('a view of a conversation that goes on follows it: at the end it stays there, elsewhere it does not move', async () => {
  const talk = new m.Conversation();
  for (let i = 0; i < 20; i++) { talk.add({ kind: 'you', text: `question ${i}`, place: i }); }
  const running = talk.add(step('Bash(make)', '', { running: true, summary: 'running' }));
  const content = m.conversationView(talk, { paint: plain, toolNames: new Set(), copy: () => {} });
  const view = open(content, { rows: 12, item: content.show(running) });
  assert.match(view.screen().join('\n'), /[▌>][▾-] … Bash\(make\) {2}running\n {5}\(no output yet\)/);
  const later = () => new Promise(resolve => setTimeout(resolve, 320));
  running.output = Array.from({ length: 30 }, (_, i) => `built ${i + 1}`).join('\n');
  talk.touch();
  await later();
  assert.match(view.screen()[10], /built 30/, 'the end is where it was, so it shows the end');
  view.press('home');
  const top = view.screen().slice(1, 11);
  talk.add({ kind: 'codico', text: 'All built.' });
  await later();
  assert.deepEqual(view.screen().slice(1, 11), top);
  view.press('tab', 'return');
  assert.match(view.screen().join('\n'), /[▌>][▸+] … Bash\(make\)/, 'the same step folds');
  view.press('escape');
  const drawn = view.out.text.length;
  talk.add({ kind: 'codico', text: 'More.' });
  await later();
  assert.equal(view.out.text.length, drawn, 'nothing is drawn once it is closed');
});

test('the conversation record: going back forgets what came after, a summary the places', () => {
  const talk = new m.Conversation();
  talk.add({ kind: 'you', text: 'one', place: 0 });
  talk.add({ kind: 'codico', text: 'first' });
  talk.add({ kind: 'you', text: 'said while it worked' });
  talk.add({ kind: 'you', text: 'two', place: 4 });
  talk.add({ kind: 'codico', text: 'second' });
  assert.equal(talk.lastAnswer, 'second');
  talk.cutAt(4);
  assert.deepEqual([talk.blocks.length, talk.lastAnswer], [3, 'first']);
  talk.forgetPlaces();
  talk.add({ kind: 'you', text: 'three', place: 0 });
  talk.cutAt(0);
  assert.equal(talk.blocks.length, 3, 'the request before the summary is not taken for this one');
  assert.deepEqual(m.codeBlocks('a\n```js\nlet a = 1;\n\nlet b;\n```\ntext\n~~~\nplain\n~~~\n```\nnot closed'), [{ lang: 'js', code: 'let a = 1;\n\nlet b;' }, { lang: '', code: 'plain' }]);
});

test('changes in full screen: numbers, two columns, files that fold, an editor', () => {
  const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const after = before.replace('line 10\n', 'line 10 changed\n').replace('line 25\n', '');
  const files = [m.diffFile('src/a.js', before, after), m.diffFile('b.txt', undefined, 'new\n'), m.diffFile('c.txt', 'old\n', undefined)];
  const edited = [];
  const view = open(m.diffView(files, { paint: plain, title: 'Changes', edit: file => { edited.push(file); return 'opening'; } }), { columns: 101, rows: 40 });
  assert.match(view.screen()[0], /Changes · 3 files · \+2 −3/);
  const text = view.screen().join('\n');
  assert.match(text, / {2}9 {3}9 {3}line 9\n 10 {5}− line 10\n {5}10 \+ line 10 changed\n 11 {2}11 {3}line 11/);
  assert.match(text, /⋯|\.\.\./, 'between two places far apart');
  assert.match(text, / 25 {5}− line 25\n 26 {2}25 {3}line 26/, 'the numbers after a removed line');
  assert.match(text, /b\.txt {2}\+1 new file/);
  assert.match(text, /c\.txt {2}−1 deleted/);
  view.press('s');
  assert.match(view.screen().join('\n'), / 10 − line 10 +│ {2}10 \+ line 10 changed/);
  view.press('tab', 'return', 'e');
  assert.doesNotMatch(view.screen().join('\n'), /line 10/);
  assert.deepEqual(edited, ['src/a.js']);
  view.press('escape');
  const narrow = open(m.diffView(files, { paint: plain, title: 'Changes' }), { columns: 60, rows: 40 });
  narrow.press('s');
  assert.match(narrow.screen()[39], /wider terminal/);
  assert.ok(narrow.screen().every(row => m.displayWidth(row) < 60));
  narrow.press('escape');
});

test('only the part of a line that changed is marked', () => {
  assert.deepEqual(m.changedPart('return value + 3;', 'return value * 30;'), { before: [13, 16], after: [13, 17] });
  assert.equal(m.changedPart('import a', 'const zebra = 1'), undefined, 'two different lines');
  const p = m.painter(true);
  const rows = m.diffView([m.diffFile('a', 'return value + 3;\n', 'return value * 3;\n')], { paint: p, title: 'x' }).rows(80, undefined);
  assert.ok(rows.some(row => row.text.includes('\x1b[7m*\x1b[27m')));
});

test('changes read from git are the ones it shows, names with spaces and accents included', { skip: !hasGit && 'git is not installed' }, t => {
  const cwd = tempDir(t);
  const git = (...args) => cp.execFileSync('git', ['-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  git('init', '-q');
  const write = (name, text) => fs.writeFileSync(path.join(cwd, name), text);
  write('a b.txt', 'one\ntwo\nthree\n');
  write('été.txt', 'un\n');
  write('gone.txt', '--- not a header\n+++ nor this\n');
  write('data.bin', Buffer.from([0, 1, 2, 3]));
  git('add', '-A');
  git('commit', '-qm', 'x');
  write('a b.txt', 'one\n2\nthree\n');
  write('été.txt', 'un\ndeux');
  write('data.bin', Buffer.from([0, 9]));
  write('new.txt', 'hello\n');
  fs.rmSync(path.join(cwd, 'gone.txt'));
  git('add', '-A');
  const files = m.parseUnified(git('diff', '--cached', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'));
  const byName = Object.fromEntries(files.map(file => [file.path, file]));
  assert.deepEqual(Object.keys(byName).sort(), ['a b.txt', 'data.bin', 'gone.txt', 'new.txt', 'été.txt'].sort());
  assert.deepEqual(byName['a b.txt'].hunks[0].lines.map(l => [l.kind, l.text, l.before, l.after]),
    [[' ', 'one', 1, 1], ['-', 'two', 2, undefined], ['+', '2', undefined, 2], [' ', 'three', 3, 3]]);
  assert.deepEqual([byName['gone.txt'].state, byName['new.txt'].state], ['deleted', 'new']);
  assert.deepEqual(byName['gone.txt'].hunks[0].lines.map(l => l.text), ['--- not a header', '+++ nor this']);
  assert.match(byName['data.bin'].note, /binary/);
  assert.equal(byName['été.txt'].hunks[0].lines.at(-1).text, 'deux');
  assert.deepEqual(byName['a b.txt'].hunks, m.diffHunks('one\ntwo\nthree\n', 'one\n2\nthree\n'), 'the same from two texts');
});

test('a menu ranks what is typed, shows kinds and marks, has keys of its own, and fits any width', async () => {
  const choices = [{ value: 'a', label: 'Set the theme', hint: 'colours', tag: 'setting' }, { value: 'b', label: '/theme', hint: 'Choose the colours', tag: 'command' },
    { value: 'c', label: 'Claude Sonnet 5.5', hint: 'a model', tag: 'model' }, { value: 'd', label: 'Other', hint: 'themes are here too', tag: 'command' }];
  assert.deepEqual(m.filterChoices(choices, 'theme').map(c => c.value), ['b', 'a', 'd']);
  assert.deepEqual(m.filterChoices(choices, 'snt55').map(c => c.value), ['c'], 'letters in their order');
  assert.deepEqual(m.filterChoices(choices, 'zq'), []);
  for (const columns of [30, 49, 80, 120]) {
    const input = new EventEmitter();
    let screen = '';
    const moved = [];
    const list = choices.map(c => ({ ...c }));
    const chosen = m.select(input, { write: t => { screen += t; }, columns }, plain, { title: 'Find', choices: list, filter: true, quiet: true,
      onMove: c => moved.push(c.value), preview: c => [`about ${c.label}`],
      onKey: (_text, key, c) => { if (key?.name !== 'tab') { return false; } c.mark = c.mark ? undefined : '★'; list.unshift(...list.splice(list.indexOf(c), 1)); return true; } });
    input.emit('keypress', undefined, { name: 'down' });
    input.emit('keypress', undefined, { name: 'down' });
    input.emit('keypress', undefined, { name: 'tab' });
    input.emit('keypress', undefined, { name: 'return' });
    assert.equal(await chosen, 'c', 'the entry stays the chosen one when the list is arranged anew');
    assert.deepEqual(moved, ['b', 'c']);
    assert.match(screen, /★ Claude/);
    // eslint-disable-next-line no-control-regex
    assert.ok(Math.max(...widths(screen.replace(/\x1b\[\d*[AJ]|\r/g, ''))) < columns, `no row wraps at ${columns} columns`);
  }
});

test('favourite models come first, then the one in use, the ones used lately and the rest', () => {
  const choices = [{ value: 'ollama/a', label: 'a' }, { value: 'ollama/b', label: 'b', current: true }, { value: 'ollama/c', label: 'c' }, { value: 'ollama/d', label: 'd' }, { value: '\u0000key', label: 'Add an API key' }];
  const shown = m.arrangeModels(choices, ['ollama/d'], ['ollama/c', 'ollama/d']);
  assert.deepEqual(shown.map(c => c.label), ['d', 'b', 'c', 'a', 'Add an API key']);
  assert.deepEqual(shown.map(c => c.mark ?? c.tag), [m.SYMBOLS.star, undefined, 'recent', undefined, undefined]);
});

test('the welcome screen and the shortcuts fit from 40 columns up', () => {
  const facts = { version: '1.2.3', model: 'a-model-with-quite-a-long-name:32b', local: true, mode: ['Agent', 'asks before each change and command'], auto: false,
    folder: '/home/someone/projects/a/very/deep/folder/that/is/long/my-project', resumed: true };
  for (const width of [40, 50, 59, 60, 68, 80, 120, 160]) {
    for (const named of [true, false]) {
      const text = m.welcome(plain, facts, width, named);
      assert.ok(Math.max(...widths(text)) < width, `${width} columns, named ${named}`);
      assert.match(text, /my-project/, 'the end of the folder is what tells it apart');
      assert.match(text, /Agent/);
    }
    assert.ok(Math.max(...widths(m.welcomeName(plain, '1.2.3', width))) < width);
    const items = m.ACTIONS.map(action => [action.keys[0], action.short]);
    const rows = m.keyColumns(plain, items, width - 1, 8, 'more: /help');
    assert.ok(rows.length <= 8 && Math.max(...rows.map(row => m.displayWidth(row.trimEnd()))) < width, `shortcuts at ${width}`);
  }
});

test('the transcript as rows of a column: colours stay in their row, and what is new is added to what is there', () => {
  const p = m.painter(true);
  const text = `${p.red('one\ntwo')} three four five six\nplain\n\x1b[1;32mgreen and bold\n still\x1b[0m\n10%\r55%\r100%\npart`;
  const rows = new m.ColumnRows(10, text);
  assert.deepEqual(rows.view(20).map(m.stripAnsi), ['one', 'two three', 'four five', 'six', 'plain', 'green and', 'bold', ' still', '100%', 'part']);
  assert.match(rows.view(20)[1], /^\x1b\[31mtwo\x1b\[39m/, 'the red that began a line earlier');
  assert.match(rows.view(20)[7], /^\x1b\[1;32m still.*\x1b\[0m$/, 'and it ends with the row');
  // The same whether the text comes at once or letter by letter.
  const slowly = new m.ColumnRows(10);
  for (const char of text) { slowly.append(char); }
  assert.deepEqual(slowly.view(20).map(m.stripAnsi), rows.view(20).map(m.stripAnsi));
  assert.deepEqual(rows.view(2, 3).map(m.stripAnsi), ['bold', ' still'].length ? rows.view(20).slice(-5, -3).map(m.stripAnsi) : []);
  rows.append('ial line\n');
  assert.deepEqual(rows.view(2).map(m.stripAnsi), ['partial', 'line']);
});

test('the side panel shares its height among the lists, and what is worked on stays in view', () => {
  const opened = [];
  const facts = { model: 'a-model', effort: 'high', mode: 'Agent mode', auto: false, folder: '/home/someone/deep/down/project', branch: 'main', context: { used: 24_000, window: 128_000 },
    tokens: { in: 34_100, out: 2_300 }, costUsd: 0.021, requests: 3,
    agents: [{ name: 'backend', role: 'developer', state: 'working', doing: 'Bash npm test', seconds: 62, tokens: 12_000, costUsd: 0, files: 2, added: 30, removed: 4, merged: false, open: () => opened.push('agent') },
      { name: 'docs', role: 'writer', state: 'done', doing: '', seconds: 20, tokens: 0, costUsd: 0, files: 1, added: 5, removed: 0, merged: false, open: () => {} }], tasks: Array.from({ length: 30 }, (_, i) => ({ status: i < 20 ? 'done' : i === 20 ? 'active' : 'pending', text: `task ${i + 1}` })),
    changes: Array.from({ length: 12 }, (_, i) => ({ path: `src/components/some/folder/File${i + 1}.tsx`, added: i, removed: 1 })), openChange: file => opened.push(file), queued: ['/status'],
    steps: [{ title: 'Read(a.txt)', state: 'done', seconds: 0.12, open: () => opened.push('step') }, { title: 'Bash(npm test)', state: 'running', seconds: 75, open: () => {} }], workedSeconds: 133, working: true };
  const panel = new m.Sidebar(plain, () => m.panelSections(plain, facts));
  for (const height of [6, 14, 24, 40, 80]) {
    for (const width of [30, 36, 52]) {
      const rows = panel.rows(height, width);
      assert.ok(rows.length <= height, `${rows.length} rows in ${height}`);
      assert.ok(rows.every(row => m.displayWidth(row) <= width), `at ${width} columns`);
    }
  }
  const text = panel.rows(40, 36).join('\n');
  assert.match(text, /^Session\n {2}a-model +high\n {2}Agent mode +main\n/);
  assert.match(text, /Agents +1 working\n {2}● backend developer +1m 02s\n {4}Bash npm test +12k\n {2}[✓v] docs writer +20s\n {4}1 file \+5 −0\n/);
  assert.match(text, /context ██░░░░░░░░ 19% +24k of 128k/);
  assert.match(panel.rows(40, 30).join('\n'), /context ██░░░░░░░░ 19%\n/, 'the numbers go first where room is short');
  assert.match(text, /34k in · 2\.3k out +\$0\.02/);
  assert.match(text, /3 requests +worked 2m 13s/);
  assert.match(text, /Tasks +20 of 30\n[\s\S]*→ task 21[\s\S]*… \d+ more/, 'the task at work is among those shown');
  assert.match(text, /…\/some\/folder\/File\d+\.tsx/, 'the end of a path');
  assert.match(panel.rows(80, 36).join('\n'), /Waiting +1\n {2}\/status[\s\S]*Read\(a\.txt\) +0\.1s[\s\S]*Bash\(npm test\) +1m 15s/);
  // With the keyboard, and with a click: the agents come first, then the changed files.
  assert.equal(panel.focus(), true);
  panel.key(undefined, { name: 'return' });
  for (let i = 0; i < 3; i++) { panel.key(undefined, { name: 'down' }); }
  assert.match(panel.rows(80, 36).join('\n'), /\n[❯>] …\/some\/folder\/File2\.tsx/, 'the chosen one is marked');
  panel.key(undefined, { name: 'return' });
  assert.deepEqual(opened, ['agent', 'src/components/some/folder/File2.tsx']);
  const rows = panel.rows(80, 36);
  assert.equal(panel.click(rows.findIndex(row => /Read\(a\.txt\)/.test(row))), true);
  assert.equal(panel.click(0), false, 'a title leads nowhere');
  assert.deepEqual(opened.slice(2), ['step']);
  assert.equal(panel.key('h', { name: 'h' }), false, 'typing goes on in the box');
  assert.equal(panel.focused, false);
  // The same in full screen, where there is no room for a panel.
  let next;
  const view = open(m.overview(plain, () => m.panelSections(plain, facts), run => { next = run; }), { columns: 90, rows: 70 });
  assert.match(view.screen().join('\n'), /Tasks[\s\S]*task 1\n[\s\S]*task 30\n[\s\S]*src\/components\/some\/folder\/File12\.tsx/, 'all of it');
  view.press('tab', 'return');
  next();
  assert.equal(opened.at(-1), 'agent', 'the first line that leads somewhere');
});

test('clicks and the wheel are read as such, never typed', () => {
  const input = new EventEmitter();
  const typed = [];
  input.on('keypress', text => typed.push(text));
  const router = new m.KeyRouter(input, { line: '', cursor: 0 }, () => {});
  const events = [];
  router.mouse = event => events.push(event);
  // As Node gives them: the start as one key, then each character.
  const mouse = text => { input.emit('keypress', undefined, { name: 'undefined', sequence: '\x1b[<' }); for (const char of text) { input.emit('keypress', char, { name: char, sequence: char }); } };
  mouse('64;20;5M');
  mouse('65;20;5M');
  mouse('0;110;7M');
  mouse('0;110;7m');
  mouse('2;1;1M');
  input.emit('keypress', 'a', { name: 'a', sequence: 'a' });
  assert.deepEqual(events, [{ kind: 'up', x: 20, y: 5 }, { kind: 'down', x: 20, y: 5 }, { kind: 'press', x: 110, y: 7 }, { kind: 'release', x: 110, y: 7 }]);
  assert.deepEqual([typed, router.wasKey], [['a'], true]);
  // A view that is open gets them, not the chat behind it.
  router.blocked = () => true;
  const seen = [];
  router.source.on('mouse', event => seen.push(event.kind));
  mouse('64;1;1M');
  assert.deepEqual([seen, events.length], [['up'], 4]);
});

test('text for the clipboard goes through the system\'s tool, else through the terminal', async () => {
  const run = async (platform, env, works) => {
    const tried = [];
    const { sequence } = await m.copyText('héllo', platform, env, async (file, args, input) => { tried.push(file); assert.equal(input, 'héllo'); return works.includes(file); });
    return [tried, sequence];
  };
  const asked = `\x1b]52;c;${Buffer.from('héllo').toString('base64')}\x07`;
  assert.deepEqual(await run('darwin', {}, ['pbcopy']), [['pbcopy'], undefined]);
  assert.deepEqual(await run('win32', {}, ['powershell.exe']), [['powershell.exe'], undefined]);
  assert.deepEqual(await run('linux', { WAYLAND_DISPLAY: 'w', DISPLAY: ':0' }, ['xclip']), [['wl-copy', 'xclip'], undefined]);
  assert.deepEqual(await run('linux', {}, []), [[], asked], 'without a desktop the terminal does it');
  assert.deepEqual(await run('darwin', { SSH_CONNECTION: 'x' }, ['pbcopy']), [[], asked], 'over SSH the clipboard is on the other side');
});

test('the settings for the look are checked before they are saved', t => {
  const file = path.join(tempDir(t), 'config.json');
  assert.equal(m.setUserConfig('theme', 'amber', file).theme, 'amber');
  assert.equal(m.setUserConfig('accent', '#AABBCC', file).accent, '#aabbcc');
  assert.deepEqual(m.setUserConfig('favoriteModels', 'ollama/a, ollama/b,ollama/a', file).favoriteModels, ['ollama/a', 'ollama/b']);
  assert.throws(() => m.setUserConfig('theme', 'nope', file), /theme must be auto, codico/);
  assert.throws(() => m.setUserConfig('accent', 'blue', file), /#6ea8fe/);
  assert.deepEqual(m.loadUserConfig(file).config, { theme: 'amber', accent: '#aabbcc', favoriteModels: ['ollama/a', 'ollama/b'] });
});
