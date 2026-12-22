'use strict';
// Desktop control (--allow-desktop): other applications' windows, read and used through the system's
// accessibility interface. A fake helper for the logic; the real one against a window of the tests' own:
// GTK through AT-SPI on Linux (where there is a desktop), Windows Forms through UI Automation on Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

const call = (args) => m.nativeToolCallToToolCall({ id: '1', name: 'desktop', arguments: args });
const signal = () => new AbortController().signal;

/** A helper that answers from a pretend desktop: one window with a field, a button and a label. */
function pretend(acted = []) {
  const windows = [{ id: '41:0:0', app: 'gedit', title: 'notes.txt', pid: 41 }, { id: '77:3:0', app: 'myapp', title: 'Codico desktop test', pid: 77 }];
  let greeted = 'Nobody yet';
  const elements = () => [
    { path: '0', role: 'panel', name: '', states: [], actions: [] },
    { path: '0/0', role: 'text', name: 'Name', value: acted.find(a => a.action === 'type')?.text, states: ['editable'], actions: ['type'] },
    { path: '0/1', role: 'button', name: 'Greet', states: [], actions: ['click'] },
    { path: '0/1/0', role: 'label', name: 'Greet', states: [], actions: ['clipboard.copy', 'menu.popup'] },
    { path: '0/2', role: 'label', name: greeted, states: [], actions: ['clipboard.copy'] },
  ].map(e => e.value === undefined ? (({ value, ...rest }) => rest)(e) : e);
  return async request => {
    if (request.op === 'windows') { return windows; }
    if (request.op === 'read') { return request.window === '77:3:0' ? { elements: elements(), more: 0 } : { elements: [], more: 0 }; }
    if (request.op === 'act') {
      acted.push(request);
      if (request.path === '0/1' && request.action === 'click') { greeted = `Hello, ${acted.find(a => a.action === 'type')?.text ?? 'nobody'}`; }
      if (request.path === '0/2') { return { error: 'refused', detail: 'it has no action to click it' }; }
      return { ok: true, element: elements().find(e => e.path === request.path) };
    }
    return { error: 'unknown', detail: '?' };
  };
}

test('the desktop tool is read from the model with what each action needs', () => {
  assert.deepEqual(call({ action: 'type', window: 'Codico', element: 'Name', text: ' Ada ' }), { type: 'desktop', action: 'type', window: 'Codico', element: 'Name', text: ' Ada ' }, 'what is typed is kept as it is');
  assert.deepEqual(call({ action: 'windows' }), { type: 'desktop', action: 'windows' });
  assert.deepEqual(call({ action: 'open', command: 'python3 app.py' }), { type: 'desktop', action: 'open', command: 'python3 app.py' });
  assert.equal(call({ action: 'click', window: 'Codico' }), null, 'a click needs an element');
  assert.equal(call({ action: 'read' }), null, 'a read needs a window');
  assert.equal(call({ action: 'type', window: 'w', element: 'e' }), null, 'typing needs the text');
  assert.equal(call({ action: 'drag', window: 'w' }), null);
  assert.deepEqual(m.parseToolCalls('```desktop\naction: read\nwindow: Codico desktop test\n```'), [{ type: 'desktop', action: 'read', window: 'Codico desktop test' }]);
});

test('windows and elements are found by their names, and a tie goes to the one that can be used', () => {
  const windows = [{ id: '1:0:0', app: 'gedit', title: 'notes.txt', pid: 1 }, { id: '2:0:0', app: 'gedit', title: 'todo.txt', pid: 2 }, { id: '3:0:0', app: 'myapp', title: 'Main', pid: 3 }];
  assert.equal(m.matchWindow(windows, 'todo').id, '2:0:0');
  assert.equal(m.matchWindow(windows, 'MYAPP').id, '3:0:0');
  assert.match(m.matchWindow(windows, 'gedit'), /^"gedit" matches 2 windows: 1:0:0 "notes.txt" \(gedit\), 2:0:0 "todo.txt" \(gedit\)\. Give its id\.$/);
  assert.match(m.matchWindow(windows, 'mail'), /^No open window is called "mail"\. Open ones: "notes\.txt" \(gedit\)/);
  const elements = [
    { path: '0/1', role: 'button', name: 'Greet', states: [], actions: ['click'] },
    { path: '0/1/0', role: 'label', name: 'Greet', states: [], actions: ['clipboard.copy'] },
    { path: '0/2', role: 'button', name: 'Save', states: [], actions: ['click'] },
    { path: '1/2', role: 'button', name: 'Save', states: [], actions: ['click'] },
  ];
  assert.equal(m.matchElement(elements, 'greet').path, '0/1', 'the button, not its label');
  assert.equal(m.matchElement(elements, '1/2').path, '1/2');
  assert.match(m.matchElement(elements, 'Save'), /^2 elements are called "Save": \[0\/2\] button, \[1\/2\] button\. Give its path\.$/);
  assert.match(m.matchElement(elements, 'Open'), /^Nothing in the window is called "Open"/);
  assert.equal(m.elementLine({ path: '0/0', role: 'text', name: 'Name', value: 'Ada', states: ['editable', 'focused'], actions: ['type', 'clipboard.copy'] }), '  [0/0] text "Name" = "Ada" (editable, focused) · type');
});

test('each step is asked first and says what it did; a refusal stops it', async () => {
  const asked = [];
  let allow = true;
  const acted = [];
  const desktop = new m.CliDesktop(async (kind, description, always) => { asked.push([description, !!always]); return allow; }, 'linux', pretend(acted));
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  assert.equal(await run({ action: 'windows' }), '2 open windows:\n- 41:0:0 "notes.txt" · gedit\n- 77:3:0 "Codico desktop test" · myapp');
  const read = await run({ action: 'read', window: 'codico' });
  assert.equal(read, 'Window "Codico desktop test" (myapp, 77:3:0): 4 elements. Act on one by its [path] or its name.\n  [0/0] text "Name" (editable) · type\n  [0/1] button "Greet" · click\n    [0/1/0] label "Greet"\n  [0/2] label "Nobody yet"');
  assert.match(await run({ action: 'type', window: 'codico', element: 'Name', text: 'Ada' }), /^Typed into the text "Name" in "Codico desktop test"\.\nNow: \[0\/0\] text "Name" = "Ada" \(editable\) · type\nRead the window again/);
  assert.match(await run({ action: 'click', window: 'codico', element: 'Greet' }), /^Clicked the button "Greet" in "Codico desktop test"\./);
  assert.match(await run({ action: 'read', window: 'codico' }), /\[0\/2\] label "Hello, Ada"/);
  assert.deepEqual(acted.map(a => [a.path, a.action, a.text]), [['0/0', 'type', 'Ada'], ['0/1', 'click', '']]);
  assert.deepEqual(asked.map(([d]) => d), [
    'Desktop: list the open windows (their titles go to the model)',
    'Desktop: read the window "Codico desktop test" of myapp (what it shows goes to the model)',
    'Desktop: type "Ada" into the text "Name" in "Codico desktop test"',
    'Desktop: click the button "Greet" in "Codico desktop test"',
    'Desktop: read the window "Codico desktop test" of myapp (what it shows goes to the model)',
  ]);
  assert.equal(m.approvalKind('command', asked[2][0]), 'desktop', 'one kind of approval: "a" allows them for the session');
  // What cannot be done is said; what is refused is not done.
  assert.equal(await run({ action: 'click', window: 'codico', element: 'Hello, Ada' }), '[desktop] Could not click the label "Hello, Ada": it has no action to click it');
  assert.match(await run({ action: 'read', window: 'mail' }), /^\[desktop\] No open window is called "mail"/);
  allow = false;
  const before = acted.length;
  assert.equal(await run({ action: 'click', window: 'codico', element: 'Greet' }), 'Denied: the user did not approve the desktop action');
  assert.equal(acted.length, before, 'nothing was done');
  // Starting a program is always asked, also when desktop actions are allowed.
  allow = true;
  asked.length = 0;
  const started = await run({ action: 'open', command: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"` });
  assert.match(started, /^Started it \(process \d+\)/);
  assert.deepEqual(asked.map(([d, always]) => [d.split('\n')[0].replace(/ ".*/, ''), d.split('\n')[1], always]), [['Desktop: start the program', 'It runs as you, outside the sandbox, until Codico ends.', true]]);
  desktop.stopAll();
});

test('what the system cannot do is explained: no accessibility library, no permission on macOS', async () => {
  const linux = new m.CliDesktop(async () => true, 'linux', async () => ({ error: 'unavailable', detail: "No module named 'gi'" }));
  assert.match(await linux.run({ type: 'desktop', action: 'windows' }, signal()), /^\[desktop\] Desktop control needs the accessibility library: No module named 'gi'\. On Debian and Ubuntu: sudo apt install python3-gi gir1\.2-atspi-2\.0$/);
  const mac = new m.CliDesktop(async () => true, 'darwin', async () => ({ error: 'permission', detail: 'osascript is not allowed assistive access (-1719)' }));
  assert.match(await mac.run({ type: 'desktop', action: 'windows' }, signal()), /Privacy & Security → Accessibility, allow the terminal app/);
});

test('the helpers of the three systems are valid programs', { skip: false }, t => {
  const python = cp.spawnSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: m.LINUX_BRIDGE, encoding: 'utf8' });
  if (python.error) { t.diagnostic('no python3 here'); } else { assert.equal(python.status, 0, python.stderr); }
  if (process.platform === 'darwin') {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-jxa-')), 'bridge.scpt');
    const compiled = cp.spawnSync('osacompile', ['-l', 'JavaScript', '-o', out, '-e', m.MAC_BRIDGE], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);
  }
  if (process.platform === 'win32') {
    const parsed = cp.spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', '$errors = $null; [void][System.Management.Automation.PSParser]::Tokenize([Console]::In.ReadToEnd(), [ref]$errors); if ($errors.Count) { $errors | ForEach-Object { $_.Message }; exit 1 }'], { input: m.WINDOWS_BRIDGE, encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr);
  }
});

/** Linux with a desktop, AT-SPI and GTK 4: else the real test is skipped. */
function linuxDesktop() {
  if (process.platform !== 'linux' || !(process.env.WAYLAND_DISPLAY || process.env.DISPLAY)) { return 'no Linux desktop here'; }
  const probe = cp.spawnSync('python3', ['-c', "import gi; gi.require_version('Atspi', '2.0'); gi.require_version('Gtk', '4.0'); from gi.repository import Atspi, Gtk; print(Atspi.get_desktop(0).get_child_count())"], { encoding: 'utf8', timeout: 10_000 });
  return probe.status === 0 ? undefined : 'no AT-SPI or GTK 4 here';
}

test('a real window on Linux: started, read, typed in, clicked, read again, ended', { skip: linuxDesktop() }, async t => {
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => desktop.stopAll());
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  const app = path.join(__dirname, 'fixtures', 'desktopApp.py');
  const started = await run({ action: 'open', command: `python3 "${app}" --minimized` });
  assert.match(started, /^Started it \(process \d+\)\. Its window: [\d:]+ "Codico desktop test"\./, started);
  const read = await run({ action: 'read', window: 'Codico desktop test' });
  assert.match(read, /\[[\d/]+\] text "Name" = "" \(editable\) · [^\n]*type/, read);
  assert.match(read, /\[[\d/]+\] button "Greet" · click/, read);
  assert.match(read, /label "Nobody yet"/);
  assert.match(await run({ action: 'type', window: 'Codico desktop test', element: 'Name', text: 'Ada' }), /^Typed into the text "Name"[\s\S]*= "Ada"/);
  assert.match(await run({ action: 'click', window: 'Codico desktop test', element: 'Greet' }), /^Clicked the button "Greet"/);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /label "Hello, Ada"/);
});

test('a real window on Windows: a form read, typed in and clicked through UI Automation', { skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-desktop-'));
  const form = path.join(dir, 'form.ps1');
  fs.writeFileSync(form, [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$form = New-Object System.Windows.Forms.Form; $form.Text = "Codico desktop test"; $form.Width = 320; $form.Height = 200',
    '$box = New-Object System.Windows.Forms.TextBox; $box.AccessibleName = "Name"; $box.Top = 10; $box.Left = 10',
    '$button = New-Object System.Windows.Forms.Button; $button.Text = "Greet"; $button.Top = 40; $button.Left = 10',
    '$label = New-Object System.Windows.Forms.Label; $label.Text = "Nobody yet"; $label.Top = 80; $label.Left = 10; $label.Width = 250',
    '$button.Add_Click({ $label.Text = "Hello, " + $box.Text })',
    '$form.Controls.AddRange(@($box, $button, $label))',
    '[System.Windows.Forms.Application]::Run($form)',
  ].join('\r\n'));
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => { desktop.stopAll(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  const started = await run({ action: 'open', command: `powershell -NoProfile -ExecutionPolicy Bypass -File "${form}"` });
  t.diagnostic(started);
  let read = '';
  for (let i = 0; i < 20 && !/Greet/.test(read); i++) { read = await run({ action: 'read', window: 'Codico desktop test' }); if (!/Greet/.test(read)) { await new Promise(resolve => setTimeout(resolve, 500)); } }
  if (!/Greet/.test(read)) { t.diagnostic(`windows: ${await run({ action: 'windows' })}`); }
  assert.match(read, /\[[\d/]+\] edit "Name"[^\n]*· type/, read);
  assert.match(read, /\[[\d/]+\] button "Greet"[^\n]*· click/, read);
  assert.match(await run({ action: 'type', window: 'Codico desktop test', element: 'Name', text: 'Ada' }), /^Typed into the edit "Name"/);
  assert.match(await run({ action: 'click', window: 'Codico desktop test', element: 'Greet' }), /^Clicked the button "Greet"/);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /text "Hello, Ada"/);
});
