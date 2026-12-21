'use strict';
// Runs the packaged CLI in a simulated terminal against a local fake model, and types into it.
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { Screen } = require('./screen.js');

const CLI = path.join(__dirname, '..', '..', 'packages', 'cli', 'bin', 'codico.js');
const PRELOAD = path.join(__dirname, 'fakeTerminal.js');
const KEYS = { enter: '\r', esc: '\x1b', up: '\x1b[A', down: '\x1b[B', end: '\x1b[F', pageUp: '\x1b[5~', pageDown: '\x1b[6~', tab: '\t', shiftTab: '\x1b[Z' };
const ctrl = letter => String.fromCharCode(letter.charCodeAt(0) - 96);
const paste = text => `\x1b[200~${text}\x1b[201~`;

/** Undo what a test set up, the latest first: the CLI stops before its folder goes (Windows keeps a folder in use). */
const undo = new WeakMap();
function cleanUp(t, step) {
  if (!undo.has(t)) {
    const steps = [];
    undo.set(t, steps);
    t.after(async () => { for (const next of steps.reverse()) { await next(); } });
  }
  undo.get(t).push(step);
}

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanUp(t, async () => {
    // On Windows a git process the CLI had started can keep the folder in use for a moment longer.
    for (let attempt = 0; attempt < 20; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return; }
      catch { await new Promise(resolve => setTimeout(resolve, 250)); }
    }
  });
  return dir;
}

/** A path as a shell (or a terminal, for a dropped file) writes it. */
const shellEscaped = file => file.replace(/[\\ ]/g, '\\$&');

/**
 * A local model server. `script(request)` gets the last thing the user said and how many tool results
 * followed it, and gives the reply: { text } or { tool: [name, arguments] }.
 */
async function fakeModel(t, script, models = ['test-model']) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', async () => {
      if (request.method === 'GET') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ models: models.map(name => ({ name })), data: models.map(id => ({ id })) }));
        return;
      }
      const sent = JSON.parse(body || '{}');
      if (request.url === '/api/pull') {
        // Ollama downloading a model: its progress, a line at a time.
        models.push(sent.name);
        for (const step of [{ status: 'pulling manifest' }, { status: 'downloading', total: 100, completed: 40 }, { status: 'success' }]) { response.write(JSON.stringify(step) + '\n'); }
        response.end();
        return;
      }
      if (!sent.messages) { response.statusCode = 404; response.end('{}'); return; }
      requests.push(sent);
      const last = sent.messages.map(m => m.role).lastIndexOf('user');
      const content = sent.messages[last].content;
      const said = typeof content === 'string' ? content : content.filter(p => p.type === 'text').map(p => p.text).join('');
      const steps = sent.messages.slice(last).filter(m => m.role === 'tool').length;
      const reply = await script({ said, steps, sent });
      const delta = reply.tool
        ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${steps}`, type: 'function', function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] }
        : { role: 'assistant', content: reply.text };
      response.setHeader('content-type', 'text/event-stream');
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reply.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanUp(t, () => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

// eslint-disable-next-line no-control-regex
const plain = text => text.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[78]/g, '');

/** Start the CLI. `args` replaces the usual ones (a local model, edits and commands allowed). */
function start(t, { url, cwd, home, args, env = {}, columns = 80, rows = 24 }) {
  const child = cp.spawn(process.execPath, ['-r', PRELOAD, CLI, ...(args ?? ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands'])], {
    cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, '.codico', 'config.json'), TEST_COLUMNS: String(columns), TEST_ROWS: String(rows),
      TERM: 'xterm-256color', WT_SESSION: 'test', NO_COLOR: '', FORCE_COLOR: '0', CODICO_MODEL: '', EDITOR: 'false', VISUAL: '', TERM_PROGRAM: '', ...env },
  });
  let output = '';
  let seen = 0;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  const terminal = new Screen(columns, rows);
  let drawn = 0;
  const draw = () => { terminal.write(output.slice(drawn)); drawn = output.length; return terminal; };
  cleanUp(t, async () => { child.kill('SIGKILL'); await exited; });
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const session = {
    /** Everything shown so far, without colours and cursor movement. */
    text: () => plain(output),
    raw: () => output,
    /** The rows on the screen now, as a terminal shows them. */
    screen: () => draw().text(),
    /** Everything on the terminal's own screen and above it (not what the wide layout or a view shows). */
    scrollback: () => draw().scrollback(),
    /** Wait until the screen shows something. */
    async shows(pattern, what = String(pattern), ms = process.env.CI ? 20_000 : 8_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const match = pattern.exec(draw().text().join('\n'));
        if (match) { seen = plain(output).length; await pause(40); return match; }
        if (Date.now() > deadline) { throw new Error(`The screen does not show ${what}:\n${terminal.text().join('\n')}`); }
        await pause(25);
      }
    },
    /** Send keys as one piece of input (a key, or pasted text). */
    async send(keys) { child.stdin.write(keys); await pause(keys === KEYS.esc ? 150 : 60); },
    /** Type text one key at a time, then a key such as enter. */
    async type(text, last) {
      for (const char of text) { child.stdin.write(char); await pause(2); }
      await pause(60);
      if (last) { await session.send(last); }
    },
    /** Wait until something matches after the last match. */
    async until(pattern, what = String(pattern), ms = process.env.CI ? 20_000 : 8_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const match = pattern.exec(plain(output).slice(seen));
        if (match) { seen += match.index + match[0].length; await pause(40); return match; }
        if (Date.now() > deadline) { throw new Error(`Did not see ${what}. The end of the output:\n${plain(output).slice(-2500)}`); }
        await pause(25);
      }
    },
    resize(size) { draw().resize(size.columns, size.rows); child.send(size); return pause(200); },
    exited,
    kill: signal => child.kill(signal),
  };
  return session;
}

module.exports = { KEYS, ctrl, paste, fakeModel, start, tempDir, shellEscaped, plain };
