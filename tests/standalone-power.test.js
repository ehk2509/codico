'use strict';
// The standalone CLI's power features: checkpoints and undo, schedules, rules, images, MCP over HTTP,
// history, MCP and key management, project hooks, new options, piped input and the JSON run result.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs a test with ~/.codico redirected to a temporary folder. */
function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

function capture() {
  let text = '';
  const stream = { write: s => { text += s; return true; }, isTTY: false, columns: 100 };
  return { stream, text: () => text };
}

const hasGit = cp.spawnSync('git', ['--version']).status === 0;

test('checkpoints put files back as they were before a request, and /redo takes that back', { skip: !hasGit && 'git is not installed' }, async t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-cp-');
  fs.writeFileSync(path.join(cwd, 'app.js'), 'one\n');
  const checkpoints = new m.Checkpoints(cwd);
  assert.match(await checkpoints.snapshot('change app.js'), /^[0-9a-f]{40,64}$/);
  fs.writeFileSync(path.join(cwd, 'app.js'), 'two\n');
  fs.writeFileSync(path.join(cwd, 'new.js'), 'created\n');
  const changes = await checkpoints.changesSince();
  assert.deepEqual(changes.map(c => `${c.status} ${c.path}`).sort(), ['added new.js', 'modified app.js']);
  const undone = await checkpoints.undo();
  assert.equal(undone.label, 'change app.js');
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'one\n');
  assert.equal(fs.existsSync(path.join(cwd, 'new.js')), false);
  assert.equal(checkpoints.list.length, 0);
  await checkpoints.redo();
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'two\n');
  assert.equal(fs.readFileSync(path.join(cwd, 'new.js'), 'utf8'), 'created\n');
  assert.match((await checkpoints.redo()).error, /nothing to redo/);
});

test('schedules use five-field cron expressions', () => {
  const at = new Date(2026, 11, 21, 9, 0);   // Monday 21 December 2026, 09:00
  assert.equal(m.cronMatches('0 9 * * 1-5', at), true);
  assert.equal(m.cronMatches('0 9 * * 6,7', at), false);
  assert.equal(m.cronMatches('*/15 * * * *', new Date(2026, 0, 1, 10, 45)), true);
  assert.equal(m.cronMatches('*/15 * * * *', new Date(2026, 0, 1, 10, 46)), false);
  assert.equal(m.cronMatches('0 9 1 * 0', at), false, 'day 1 or Sunday: neither');
  assert.equal(m.cronMatches('0 9 21 * 0', at), true, 'day 21 or Sunday: the day matches');
  assert.throws(() => m.cronMatches('0 9 * *', at), /five fields/);
  assert.throws(() => m.cronMatches('61 * * * *', at), /out of range/);
});

test('rules: other tools\' rule files are read, and a rule with paths applies once a matching file is touched', t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-rules-');
  fs.writeFileSync(path.join(cwd, '.cursorrules'), 'Use tabs.');
  fs.mkdirSync(path.join(cwd, '.codico', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.codico', 'rules', 'always.md'), 'Write tests first.');
  fs.writeFileSync(path.join(cwd, '.codico', 'rules', 'api.md'), '---\npaths: ["src/api/**"]\n---\nValidate every request body.');
  const before = new m.ProjectContext(cwd);
  assert.match(before.preamble, /Use tabs\./);
  assert.match(before.preamble, /Write tests first\./);
  assert.doesNotMatch(before.preamble, /Validate every request body/);
  assert.equal(before.conditionalRules, 1);
  const after = new m.ProjectContext(cwd, ['src/api/users.ts']);
  assert.match(after.preamble, /Rule for the files being worked on: \.codico\/rules\/api\.md\]\nValidate every request body/);
  const listed = m.parseRule('x.md', '---\npaths:\n  - "*.test.js"\n  - docs/**\n---\nBody');
  assert.equal(listed.paths.length, 2);
  assert.ok(listed.paths[0].test('src/a.test.js'), 'a bare file glob matches at any depth');
});

test('an @image is attached as an image, read through the workspace guard', async t => {
  const cwd = tempDir(t, 'codico-img-');
  fs.writeFileSync(path.join(cwd, 'mock.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const workspace = new m.NodeWorkspace(cwd);
  const result = await m.attachMentions('fix the layout in @mock.png', workspace, new AbortController().signal);
  assert.deepEqual(result.attached, ['mock.png (image)']);
  assert.match(result.images[0], /^data:image\/png;base64,iVBORw==$/);
  assert.equal(result.prompt, 'fix the layout in @mock.png', 'the image goes as an image, not as text');
  let sent;
  const agent = new m.StandaloneAgent({ cwd, model: 'mock', stream: async function* (history) { sent = history[history.length - 1]; yield { type: 'content', text: 'ok' }; } });
  await agent.run('look', undefined, result.images);
  assert.equal(sent.content[1].type, 'image_url');
});

test('an MCP server over streamable HTTP: tools are listed and called, with the session id', async t => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, session: req.headers['mcp-session-id'], auth: req.headers.authorization });
      if (msg.id === undefined) { res.writeHead(202).end(); return; }
      const result = msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {} }
        : msg.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'echo: ' + msg.params.arguments.text }] };
      if (msg.method === 'tools/call') {   // answered as an event stream
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'abc123' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const cwd = tempDir(t, 'codico-mcp-');
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { remote: { url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: 'Bearer ${CODICO_TEST_TOKEN}' } } } }));
  process.env.CODICO_TEST_TOKEN = 'secret';
  const prompts = [];
  const mcp = new m.StdioMcp(cwd, async (_kind, description) => { prompts.push(description); return true; });
  const issues = await mcp.connect(m.loadMcpConfig(cwd));
  t.after(() => mcp.close());
  assert.deepEqual(issues, []);
  assert.match(prompts[0], /Connect to MCP server remote at http:/);
  assert.deepEqual(mcp.tools.map(x => `${x.server}/${x.name}`), ['remote/echo']);
  assert.match(await mcp.call('remote', 'echo', { text: 'hi' }, new AbortController().signal), /echo: hi/);
  assert.equal(seen.find(s => s.method === 'tools/list').session, 'abc123', 'the session id is sent back');
  assert.equal(seen[0].auth, 'Bearer secret', 'header values expand environment variables');
});

test('codico mcp adds, lists and removes servers in .mcp.json', async t => {
  const cwd = tempDir(t, 'codico-mcpcmd-');
  const out = capture();
  const ctx = { cwd, json: false, p: m.painter(false), out: out.stream, err: out.stream, ollamaUrl: '', interactive: false };
  await m.mcpCommand(['add', 'files', '--env', 'ROOT=.', '--', 'npx', '-y', '@modelcontextprotocol/server-filesystem', '.'], ctx);
  await m.mcpCommand(['add', 'docs', 'https://example.com/mcp', '--header', 'Authorization: Bearer ${TOKEN}'], ctx);
  const config = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8'));
  assert.deepEqual(config.mcpServers.files, { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], env: { ROOT: '.' } });
  assert.deepEqual(config.mcpServers.docs, { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } });
  await m.mcpCommand(['list'], ctx);
  assert.match(out.text(), /files +npx -y/);
  await m.mcpCommand(['remove', 'files'], ctx);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8')).mcpServers), ['docs']);
  await assert.rejects(m.mcpCommand(['add', 'bad'], ctx), /command after --|http/);
});

test('codico history lists, renames, exports and deletes conversations', async t => {
  const cwd = tempDir(t, 'codico-hist-');
  const base = tempDir(t, 'codico-sessions-');
  const store = new m.SessionStore(cwd, base);
  const session = store.create('ollama/x');
  session.history.push({ role: 'user', content: 'Add a login page' }, { role: 'assistant', content: 'Done: login.html' });
  store.save(session);
  assert.equal(store.list()[0].title, 'Add a login page');
  assert.equal(store.find(session.id.slice(0, 6)).id, session.id, 'found by the start of its id');
  const html = m.sessionHtml(session);
  assert.match(html, /<h1>Add a login page<\/h1>/);
  assert.match(html, /Done: login\.html/);
  assert.doesNotMatch(m.sessionHtml({ ...session, history: [{ role: 'user', content: '<script>x</script>' }] }), /<script>x/, 'escaped');
});

test('codico auth saves keys privately; saved keys are used where the environment has none', async t => {
  isolatedHome(t);
  const out = capture();
  const ctx = { cwd: os.tmpdir(), json: false, p: m.painter(false), out: out.stream, err: out.stream, ollamaUrl: '', interactive: false };
  await m.authCommand(['set', 'deepseek', 'sk-test-1234567890'], ctx);
  assert.deepEqual(m.loadCredentials(), { DEEPSEEK_API_KEY: 'sk-test-1234567890' });
  const env = {};
  assert.deepEqual(m.applyCredentials(env), ['DEEPSEEK_API_KEY']);
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-test-1234567890');
  const preset = { DEEPSEEK_API_KEY: 'from-env' };
  m.applyCredentials(preset);
  assert.equal(preset.DEEPSEEK_API_KEY, 'from-env', 'the environment wins');
  await m.authCommand(['list'], ctx);
  assert.match(out.text(), /deepseek +DEEPSEEK_API_KEY +sk-…7890/);
  assert.doesNotMatch(out.text(), /sk-test-1234567890/, 'never printed whole');
  await m.authCommand(['remove', 'deepseek'], ctx);
  assert.deepEqual(m.loadCredentials(), {});
  await assert.rejects(m.authCommand(['set', 'nope', 'k'], ctx), /Unknown provider/);
});

test('project hooks: a before hook can refuse an edit, an after hook reports on it', async t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-hooks-');
  fs.mkdirSync(path.join(cwd, '.codico'));
  const node = JSON.stringify(process.execPath);
  fs.writeFileSync(path.join(cwd, '.codico', 'hooks.json'), JSON.stringify({ hooks: [
    { event: 'beforeEdit', match: '*.lock', command: `${node} -e "process.exit(3)"`, name: 'no lock files' },
    { event: 'afterEdit', match: '*.js', command: `${node} -e "console.log('formatted')"`, name: 'format' },
  ] }));
  const hooks = new m.CliHooks(cwd, undefined, true);
  assert.equal(hooks.hooks.length, 2);
  let step = 0;
  const events = [];
  const agent = new m.StandaloneAgent({ cwd, model: 'mock', permissions: 'edits', approve: async () => true, hooks, onEvent: e => events.push(e),
    stream: async function* () {
      step++;
      if (step === 1) { yield { type: 'native_tool', call: { id: 'a', name: 'write_file', arguments: { filepath: 'deps.lock', content: 'x' } } }; return; }
      if (step === 2) { yield { type: 'native_tool', call: { id: 'b', name: 'write_file', arguments: { filepath: 'app.js', content: 'x' } } }; return; }
      yield { type: 'content', text: 'done' };
    } });
  await agent.run('write two files');
  const results = events.filter(e => e.type === 'toolResult');
  assert.match(results[0].text, /Refused by the project's beforeEdit hook "no lock files"/);
  assert.equal(results[0].ok, false);
  assert.equal(fs.existsSync(path.join(cwd, 'deps.lock')), false);
  assert.match(results[1].text, /afterEdit hook "format" passed\]\nformatted/);
  // Without --allow-hooks and nobody to ask, hooks do not run.
  const silent = new m.CliHooks(cwd, undefined, false);
  assert.equal(await silent.before({ type: 'write_file', filepath: 'deps.lock', content: '' }, new AbortController().signal), '');
});

test('the new options and subcommands parse', () => {
  const o = m.parseCliArgs(['agent', 'fix it', '--timeout', '90', '--system', 'Be brief', '--compaction', 'off', '--allow-hooks', '--worktree']);
  assert.deepEqual([o.timeoutSeconds, o.system, o.compaction, o.allowHooks, o.worktree], [90, 'Be brief', 'off', true, true]);
  assert.equal(m.parseCliArgs(['agent', 'x', '--background']).background, true);
  assert.throws(() => m.parseCliArgs(['chat', '--background']), /goes with codico agent/);
  assert.throws(() => m.parseCliArgs(['agent', 'x', '--compaction', 'sometimes']), /auto or off/);
  const sub = m.parseCliArgs(['mcp', 'add', 'files', '--json', '--', 'npx', '--yes', 'server']);
  assert.equal(sub.mode, 'mcp');
  assert.deepEqual(sub.args, ['add', 'files', '--', 'npx', '--yes', 'server'], 'subcommand arguments are kept as given');
  assert.equal(sub.json, true);
  assert.throws(() => m.parseCliArgs(['agent']), /requires a task/);
  assert.equal(m.parseCliArgs(['agent'], { stdinPrompt: true }).mode, 'agent', 'piped input can supply the task');
  assert.equal(m.parseCliArgs(['review this'], { stdinPrompt: true }).mode, 'agent', 'text with piped input is a one-shot task');
});

test('piped input becomes the task, and --json ends with a run_result line', t => {
  const bin = path.join(__dirname, '..', 'bin', 'codico.js');
  const home = tempDir(t, 'codico-pipe-');
  const run = cp.spawnSync(process.execPath, [bin, 'agent', '--json', '--no-session', '--model', 'ollama/missing', '--ollama-url', 'http://127.0.0.1:9'],
    { input: 'Reply with pong', encoding: 'utf8', timeout: 30000, env: { ...process.env, CODICO_CONFIG: path.join(home, 'config.json') } });
  const lines = run.stdout.trim().split('\n').map(l => JSON.parse(l));
  const result = lines.find(l => l.type === 'run_result');
  assert.ok(result, run.stdout + run.stderr);
  assert.equal(result.ok, false, 'no model server: the run fails, and says so');
  assert.match(result.error, /\S/);
  assert.equal(typeof result.durationMs, 'number');
  assert.equal(run.status, 1);
});
