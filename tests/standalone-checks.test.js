'use strict';
// Checking a change in the CLI: test scripts known by their names, a dev server that keeps running (the app
// tool), and browser checks that see the page's errors, answer its dialogs and count as verification.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const m = require('../dist/standalone.js');

/**
 * What a test made, undone in the reverse order of its making: a server ends before its folder goes
 * (Windows keeps the folder a process runs in). Each step runs even when one before it failed.
 */
const undo = new WeakMap();
const later = (t, step) => {
  if (!undo.has(t)) {
    const steps = [];
    undo.set(t, steps);
    t.after(async () => {
      let failure;
      for (const next of steps.reverse()) { try { await next(); } catch (error) { failure ??= error; } }
      if (failure) { throw failure; }
    });
  }
  undo.get(t).push(step);
};
const tempDir = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  later(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  return dir;
};
/** Whether something answers at the port. */
const answers = port => new Promise(resolve => {
  const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 1000 }, response => { response.resume(); resolve(true); });
  request.on('error', () => resolve(false));
  request.on('timeout', () => { request.destroy(); resolve(false); });
});
/** Until nothing answers at the port any more (a stopped server takes a moment to end on Windows). */
const gone = async port => { for (let i = 0; i < 40 && await answers(port); i++) { await new Promise(resolve => setTimeout(resolve, 250)); } };
const freePort = () => new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const signal = () => new AbortController().signal;

test('a test script is known by its name, also at the top of the project', () => {
  const kind = command => m.classifyCheck(command);
  for (const command of ['node test.js', 'node tests.js', 'python3 test.py', 'node run-tests.js', 'python run_tests.py', 'bash test.sh', './test.sh', 'cd todo && node test.js']) {
    assert.equal(kind(command), 'test', command);
  }
  for (const command of ['node app.js', 'node server.js', 'node contest.js', 'python3 latest.py']) { assert.equal(kind(command), null, command); }
});

test('a browser check that passes verifies the change; one that fails must pass again', () => {
  const checks = new m.TurnChecks();
  checks.observe({ type: 'write_file', filepath: 'index.html', content: '<ul id="list"></ul>' }, 'Wrote index.html (20 bytes)');
  assert.equal(checks.report().status, 'unverified');
  checks.observe({ type: 'browser_expect', selector: '#list', text: 'Buy milk' }, '[browser_expect: #list shows "Buy milk"] FAILED: the element shows "" (waited 5000 ms).');
  assert.deepEqual([checks.report().status, checks.report().note], ['failed', 'A post-edit test check failed (browser check #list shows "Buy milk": the element shows "" (waited 5000 ms).).']);
  checks.observe({ type: 'browser_expect', selector: '#list', text: 'Buy milk' }, '[browser_expect: #list shows "Buy milk"] PASSED: the element shows "Buy milk".');
  assert.deepEqual([checks.report().status, checks.report().note], ['passed', 'A browser check #list shows "Buy milk" passed.']);
  // A passing root test script counts too.
  const script = new m.TurnChecks();
  script.observe({ type: 'edit_file', filepath: 'todo.js', oldStr: 'a', newStr: 'b' }, 'Edited todo.js at line 1');
  script.observe({ type: 'run_terminal', command: 'node test.js' }, 'Exit code: 0\nAll 4 tests passed');
  assert.equal(script.report().status, 'passed');
});

test('a check that ran in the sandbox counts like any other; one that timed out or was stopped did not finish', () => {
  const edited = () => {
    const checks = new m.TurnChecks();
    checks.observe({ type: 'edit_file', filepath: 'sum.js', oldStr: 'a', newStr: 'b' }, 'Edited sum.js at line 1');
    return checks;
  };
  // Commands nobody approved run in the sandbox (Auto mode), and their result says so after the exit code
  const passed = edited();
  passed.observe({ type: 'run_terminal', command: 'node --test tests/sum.test.js' }, 'Exit code: 0 (sandboxed)\n# pass 1\n# fail 0\n');
  assert.equal(passed.report().status, 'passed', 'not "did not finish"');
  const failed = edited();
  failed.observe({ type: 'run_terminal', command: 'node --test tests/sum.test.js' }, 'Exit code: 1 (sandboxed)\n# pass 0\n# fail 1\n');
  assert.equal(failed.report().status, 'failed');
  for (const ending of ['Exit code: 124 (timed out) (sandboxed)', 'Exit code: 0 (stopped)']) {
    const late = edited();
    late.observe({ type: 'run_terminal', command: 'node --test tests/sum.test.js' }, `${ending}\n# pass 1\n`);
    assert.deepEqual([late.report().status, late.report().note], ['failed', 'A post-edit test check failed (did not finish).'], ending);
  }
});

test('the app tool starts a server that keeps running, gives its log, and stops it', async t => {
  const cwd = tempDir(t, 'codico-app-');
  const port = await freePort();
  fs.writeFileSync(path.join(cwd, 'server.js'), `require('http').createServer((q, r) => { console.log('request ' + q.url); r.end('hi'); }).listen(${port}, '127.0.0.1', () => console.log('listening on ${port}'));\n`);
  const asked = [];
  let allow = true;
  const space = new m.NodeWorkspace(cwd, 'all', async () => allow, async (kind, description) => { asked.push(description); return { approved: allow }; });
  const origins = [];
  space.onApp = origin => origins.push(origin);
  later(t, async () => { space.apps.stop(); await gone(port); });
  const run = tool => space.execute({ type: 'app', ...tool }, signal());
  const command = `"${process.execPath}" server.js`;
  const started = await run({ action: 'start', command, url: `http://127.0.0.1:${port}/` });
  assert.match(started, new RegExp(`^\\[app start: .*server\\.js\\] Running: http://127\\.0\\.0\\.1:${port} answers\\.`));
  assert.deepEqual(asked, [`Run command: ${command}`]);
  assert.deepEqual(origins, [`http://127.0.0.1:${port}`]);
  assert.match(await run({ action: 'logs' }), new RegExp(`running\\): .*server\\.js\\n[\\s\\S]*listening on ${port}[\\s\\S]*request /`));
  assert.match(await run({ action: 'start', command, url: `http://127.0.0.1:${port}/` }), /Already running at/);
  assert.equal(await run({ action: 'stop' }), '[app stop] Stopped 1 app.');
  await gone(port);
  assert.equal(await answers(port), false, 'the server ended');
  assert.equal(await run({ action: 'logs' }), '[app logs]\nNo app is running.');
  // Not approved, or commands off: nothing starts.
  allow = false;
  assert.equal(await run({ action: 'start', command, url: `http://127.0.0.1:${port}/` }), 'Denied: user did not approve starting the app');
  const reading = new m.NodeWorkspace(cwd, 'edits', async () => true);
  assert.match(await reading.execute({ type: 'app', action: 'start', command, url: `http://127.0.0.1:${port}/` }, signal()), /^Denied: starting an app runs a command; commands are disabled/);
});

test('the agent is offered the app tool where commands run, and browser checks and dialog answers with the browser', async t => {
  const cwd = tempDir(t, 'codico-app-agent-');
  const offered = {};
  const look = permissions => async function* (history, tools) { offered[permissions] = tools; yield { type: 'content', text: 'ok' }; yield { type: 'finish', reason: 'stop' }; };
  const browser = { execute: async () => '', allowOrigin: () => {}, close: async () => {} };
  await m.createCodicoAgent({ cwd, model: 'm', permissions: 'all', browser, stream: look('all') }).run('hi');
  await m.createCodicoAgent({ cwd, model: 'm', permissions: 'edits', stream: look('edits') }).run('hi');
  const named = (tools, name) => tools.find(tool => tool.name === name);
  assert.match(named(offered.all, 'app').description, /keeps running until you stop it or Codico ends/);
  assert.match(named(offered.all, 'browser_expect').description, /A passing check counts as verifying the change\./);
  assert.ok(named(offered.all, 'browser_click').inputSchema.properties.dialog);
  assert.ok(named(offered.all, 'browser_type').inputSchema.properties.dialog);
  assert.equal(named(offered.edits, 'app'), undefined, 'no commands, no app');
  assert.deepEqual(m.nativeToolCallToToolCall({ id: '1', name: 'browser_click', arguments: { selector: '#add', dialog: 'Buy milk' } }), { type: 'browser_click', selector: '#add', dialog: 'Buy milk' });
});

/** A Chrome or Chromium installed here, or undefined (the browser tests are skipped). */
const chrome = [
  process.env.CODICO_CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
].find(file => file && fs.existsSync(file));

const TODO_PAGE = `<!doctype html><html><body>
<button id="add" onclick="const t = prompt('New task?'); if (t) { const li = document.createElement('li'); li.textContent = t; document.getElementById('list').append(li); }">Add</button>
<button id="clear" onclick="if (confirm('Clear the list?')) { document.getElementById('list').innerHTML = ''; }">Clear</button>
<button id="break" onclick="undefinedFunction()">Break</button>
<ul id="list"></ul>
<script>console.error('boom: the store is empty');</script>
</body></html>`;

test('in the browser: errors the page reports, its dialogs answered, and checks that wait for the page', { skip: !chrome && 'no Chrome or Chromium here' }, async t => {
  const server = http.createServer((request, response) => { response.setHeader('content-type', 'text/html'); response.end(TODO_PAGE); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = new m.CliBrowser(async () => true, chrome, false, tempDir(t, 'codico-checks-'));
  t.after(() => browser.close());
  const run = tool => browser.execute(tool, signal());
  // A local address only once Codico started an app there.
  assert.match(await run({ type: 'browser_navigate', url: origin }), /^Denied: unsupported, credential-bearing or private-network URL$/);
  browser.allowOrigin(origin);
  const opened = await run({ type: 'browser_navigate', url: origin });
  assert.match(opened, /\nErrors on the page \(1 new\): console: boom: the store is empty$/);
  assert.match(await run({ type: 'browser_click', selector: '#add', dialog: 'Buy milk' }), /^Clicked #add\nDialogs: A prompt asked "New task\?" and was answered "Buy milk"\.$/);
  assert.equal(await run({ type: 'browser_expect', selector: '#list', text: 'Buy milk' }), '[browser_expect: #list shows "Buy milk"] PASSED: the element shows "Buy milk".\nErrors on this page so far (1): console: boom: the store is empty');
  assert.match(await run({ type: 'browser_click', selector: '#add' }), /Dialogs: A prompt asked "New task\?" and was dismissed \(give the step a dialog answer to accept it/);
  assert.match(await run({ type: 'browser_click', selector: '#clear', dialog: true }), /A confirm asked "Clear the list\?" and was accepted\./);
  assert.match(await run({ type: 'browser_expect', selector: '#list li', state: 'absent' }), /^\[browser_expect: #list li is absent\] PASSED/);
  assert.match(await run({ type: 'browser_click', selector: '#break' }), /\nErrors on the page \(1 new\): page error: .*undefinedFunction/);
  assert.match(await run({ type: 'browser_expect', text: 'Nope', timeoutMs: 600 }), /^\[browser_expect: the page shows "Nope"\] FAILED: the page does not show the text \(waited 600 ms\)\./);
});
