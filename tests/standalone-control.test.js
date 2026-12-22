'use strict';
// The CLI's control and visibility features: approvals that say why or change the proposal, approval
// kinds and read-only commands, rewinding and diffs from checkpoints, rules that can be turned off, MCP
// server status and sign-in, notifications, clickable paths, the task list, history search and favourites.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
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

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const signal = () => new AbortController().signal;

test('read-only commands are recognised; anything that could write, run something else or read a secret is not', () => {
  for (const command of ['git status', 'git diff --stat', 'git log --oneline -5', 'git --no-pager log -3', 'git branch',
    'git branch -a', 'git branch --list "feat/*"', 'git tag', 'git tag -l "v1.*"', 'git remote -v', 'git stash list', 'git config --get user.name',
    'git show HEAD:src/app.js', 'ls -la', 'ls src', 'dir /s /b', 'pwd', 'cat README.md', 'head -n 20 src/app.js', 'wc -l src/app.js',
    'grep -n TODO src/app.js', 'rg "fn main"', 'find . -name "*.ts"', 'findstr /i todo app.js', 'node --version', 'git --version', 'echo hello']) {
    assert.equal(m.isReadOnlyCommand(command), true, command);
  }
  for (const command of ['git push', 'git commit -m x', 'git checkout main', 'git branch -D main', 'git branch -l -D main', 'git branch new-feature',
    'git tag v2', 'git tag -l -d v1', 'git remote add x y', 'git stash', 'git config user.name x', 'git -c core.pager=evil log',
    'git diff --output=x.patch', 'git log --ext-diff', 'git grep --no-exclude-standard key', 'git show HEAD:.env', 'git blame --contents=/etc/passwd x',
    'rm -rf build', 'npm test', 'npm install', 'node app.js', 'python script.py', './run.sh', 'bin/tool', 'cat .env', 'cat config/.env.local',
    'cat ~/.ssh/id_rsa', 'cat ../other/file', 'cat /etc/passwd', 'type C:\\Windows\\win.ini', 'ls /usr', 'cat *.js', 'cat .git/config',
    'grep -r token .', 'grep -f patterns.txt x', 'rg --pre cat x', 'rg -uu key', 'rg --follow x', 'find . -delete', 'find . -exec rm {} ;',
    'findstr /s key *.js', 'ls; rm x', 'ls && rm x', 'echo $HOME', 'echo `whoami`', 'echo hi > out.txt', 'cat a | sh', 'echo %PATH%',
    'ls "unclosed', 'sort -o x y', 'curl https://example.com',
    // Another spelling of an option: escaped, shortened, combined, or behind a -- that is a value
    'find src -delet\\e', 'find -- . -delete', 'git diff --outpu\\t=src/index.js', 'git diff "a\\"" --output=src/index.js "\\""', 'git diff --outpu=x',
    'git log --author -- --output=x', 'git grep -\\O"touch x" y', 'git grep -nO"touch x" y', 'git grep --open="touch x" y', 'grep --recurs key .',
    'grep -d recurse key .', 'grep -nr key .', 'grep -e -- -r .', 'rg -nuu key', 'rg -g "*" x', 'rg --hostname-bin ./x key', 'tree -o x', 'tree -R',
    'file -C -m x', 'diff -rN . src',
    // Files a wildcard, a folder or git would reach
    'cat .en[v]', 'cat .envrc', 'grep key .en*', 'rg x .en*', 'rg x .git', 'git grep --no-index key', 'git grep --untracked x', 'git diff --no-index a b',
    'git config --list --file x',
    // Programs or settings the project chooses
    'git -C src status', 'make version', 'node version', 'bun version', 'cargo --version', 'yarn --version', 'constructor x', 'cat\u00a0x y']) {
    assert.equal(m.isReadOnlyCommand(command), false, command);
  }
  // .env to a POSIX shell; on Windows the file nv of a folder .e
  assert.equal(m.isReadOnlyCommand('cat .e\\nv', undefined, false), false);
  assert.equal(m.isReadOnlyCommand('cat .e\\nv', undefined, true), true);
});

test('read-only commands on Windows: cmd.exe quoting, its separators and short names', () => {
  for (const command of ['dir /s /b', 'type src\\app.js', 'findstr /i "to*do" app.js', 'git diff HEAD~1', 'type "my file.txt"']) {
    assert.equal(m.isReadOnlyCommand(command, undefined, true), true, command);
  }
  for (const command of ["type 'a b'", 'type a,.env', 'type ENV~1', 'type "*.js"', 'type C:\\x', 'type ..\\x', 'findstr /s key x', 'type "a\\" b"', 'type .\\.env']) {
    assert.equal(m.isReadOnlyCommand(command, undefined, true), false, command);
  }
});

test('read-only commands are checked on disk: links, ignored files and programs of the project', { skip: process.platform === 'win32' && 'needs links and a shell' }, async t => {
  const cwd = tempDir(t, 'codico-readonly-');
  const outside = tempDir(t, 'codico-outside-');
  fs.writeFileSync(path.join(outside, 'private.txt'), 'outside-secret\n');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.mkdirSync(path.join(cwd, 'kept'));
  fs.writeFileSync(path.join(cwd, 'src', 'app.js'), 'needle\n');
  fs.writeFileSync(path.join(cwd, 'kept', 'a.txt'), 'kept-secret\n');
  fs.writeFileSync(path.join(cwd, '.env'), 'KEY=env-secret\n');
  fs.symlinkSync(path.join(outside, 'private.txt'), path.join(cwd, 'link.txt'));
  fs.symlinkSync('.env', path.join(cwd, 'settings.txt'));
  fs.symlinkSync('src/app.js', path.join(cwd, 'app-link.js'));
  const readOnly = command => m.isReadOnlyCommand(command, cwd);
  for (const command of ['cat src/app.js', 'cat app-link.js', 'grep needle src/app.js', 'rg needle', 'cat kept/a.txt']) { assert.equal(readOnly(command), true, command); }
  for (const command of ['cat link.txt', 'cat settings.txt', 'grep KEY settings.txt', 'diff . src']) { assert.equal(readOnly(command), false, command); }

  fs.writeFileSync(path.join(cwd, '.codicoignore'), 'kept/\n');
  for (const command of ['cat kept/a.txt', 'cat ./kept/a.txt', 'git show HEAD:kept/a.txt', 'rg needle', 'git grep needle']) { assert.equal(readOnly(command), false, command); }
  assert.equal(readOnly('cat src/app.js'), true);

  // The rule the CLI applies, through a real command
  const asked = [];
  const workspace = new m.NodeWorkspace(cwd, 'all', async (kind, description) => {
    if (m.allowedBy(new Set(['read-commands']), m.approvalKind(kind, description, cwd))) { return true; }
    asked.push(description);
    return false;
  });
  const run = command => workspace.execute({ type: 'run_terminal', command }, signal());
  assert.match(await run('cat src/app.js'), /needle/);
  assert.doesNotMatch(await run('cat link.txt'), /outside-secret/);
  assert.doesNotMatch(await run('find src -delet\\e'), /Exit code/);
  assert.equal(asked.length, 2);
  assert.ok(fs.existsSync(path.join(cwd, 'src', 'app.js')));

  const bin = path.join(cwd, 'node_modules', '.bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'cat'), '#!/bin/sh\n', { mode: 0o755 });
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = bin + path.delimiter + before;
  assert.equal(readOnly('cat src/app.js'), false, 'the project\'s own cat');
  assert.equal(readOnly('head src/app.js'), true);
});

test('approval kinds come from what is asked; all commands include the read-only ones', () => {
  assert.equal(m.approvalKind('write', 'Write a.js\n+x'), 'edits');
  assert.equal(m.approvalKind('command', 'Run command: git status'), 'read-commands');
  assert.equal(m.approvalKind('command', 'Run command: npm test'), 'commands');
  assert.equal(m.approvalKind('command', 'Call MCP tool docs/search with {}'), 'mcp');
  assert.equal(m.approvalKind('command', 'Navigate browser to https://example.com'), 'browser');
  assert.equal(m.approvalKind('command', 'Read external webpage https://example.com'), 'web');
  assert.equal(m.approvalKind('command', 'Start MCP server files: npx server'), undefined, 'starting a server is always asked');
  assert.equal(m.allowedBy(new Set(['commands']), 'read-commands'), true);
  assert.equal(m.allowedBy(new Set(['read-commands']), 'commands'), false);
  assert.equal(m.allowedBy(new Set(['edits']), undefined), false);
  assert.deepEqual(m.APPROVAL_KINDS.map(k => k.kind), ['edits', 'read-commands', 'commands', 'mcp', 'browser', 'desktop', 'web']);
  assert.equal(m.approvalKind('command', 'Desktop: click the button "Greet" in "Main"'), 'desktop');
});

test('an approval can be refused with a reason, or approved with the person\'s own version', async t => {
  const cwd = tempDir(t, 'codico-review-');
  fs.writeFileSync(path.join(cwd, 'app.js'), 'const a = 1;\n');
  const answers = [];
  const seen = [];
  const workspace = new m.NodeWorkspace(cwd, 'all', async () => true, async (kind, description, request) => { seen.push({ kind, description, request }); return answers.shift(); });

  answers.push({ approved: false, reason: 'use let, not var' });
  const refused = await workspace.execute({ type: 'write_file', filepath: 'app.js', content: 'var a = 2;\n' }, signal());
  assert.equal(refused, 'Denied: user did not approve file write. The user said: use let, not var');
  assert.equal(seen[0].request.proposed, 'var a = 2;\n');
  assert.equal(seen[0].request.filepath, 'app.js');

  answers.push({ approved: true, content: 'let a = 2;\n' });
  const written = await workspace.execute({ type: 'write_file', filepath: 'app.js', content: 'var a = 2;\n' }, signal());
  assert.match(written, /^Wrote app\.js \(11 bytes\)\n\[The user edited your proposed change/);
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'let a = 2;\n');

  answers.push({ approved: true, content: 'let a = 3; // mine\n' });
  const edited = await workspace.execute({ type: 'edit_file', filepath: 'app.js', oldStr: 'let a = 2;', newStr: 'let a = 4;' }, signal());
  assert.match(edited, /^Edited app\.js\n\[The user edited/);
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'let a = 3; // mine\n');

  answers.push({ approved: true, content: 'node -e "console.log(41 + 1)"' });
  const ran = await workspace.execute({ type: 'run_terminal', command: 'node -e "console.log(1)"' }, signal());
  assert.match(ran, /^Exit code: 0\n\[The user changed the command before running it\. It ran: node -e "console\.log\(41 \+ 1\)"\]\n42/);
  assert.deepEqual(seen[3].request, { command: 'node -e "console.log(1)"' });

  answers.push({ approved: false, reason: 'not now' });
  assert.equal(await workspace.execute({ type: 'run_terminal', command: 'npm test' }, signal()), 'Denied: user did not approve command. The user said: not now');

  // Without a review callback, the yes/no approval decides as before.
  const plain = new m.NodeWorkspace(cwd, 'edits', async () => false);
  assert.equal(await plain.execute({ type: 'write_file', filepath: 'b.js', content: 'x' }, signal()), 'Denied: user did not approve file write');
});

test('checkpoints compare, count and show changes, and give a file back as it was', { skip: !hasGit && 'git is not installed' }, async t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-diff-');
  fs.writeFileSync(path.join(cwd, 'app.js'), 'one\ntwo\n');
  const checkpoints = new m.Checkpoints(cwd);
  const first = await checkpoints.snapshot('first request');
  assert.equal(await checkpoints.snapshot('nothing changed since'), first, 'an unchanged folder keeps the same checkpoint');
  assert.equal(checkpoints.list.length, 1);
  fs.writeFileSync(path.join(cwd, 'app.js'), 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(cwd, 'new.js'), 'x\n');
  const stats = await checkpoints.statsSince(first);
  assert.deepEqual(stats.files.map(f => `${f.path} +${f.added} -${f.removed}`).sort(), ['app.js +2 -1', 'new.js +1 -0']);
  assert.deepEqual([stats.added, stats.removed], [3, 1]);
  const only = await checkpoints.statsSince(first, ['new.js']);
  assert.deepEqual(only.files.map(f => f.path), ['new.js'], 'paths narrow the comparison');
  const diff = await checkpoints.diffSince(first, ['app.js']);
  assert.match(diff, /^-two$/m);
  assert.match(diff, /^\+TWO$/m);
  assert.doesNotMatch(diff, /new\.js/);
  assert.equal((await checkpoints.fileAt(first, 'app.js')).toString(), 'one\ntwo\n');
  assert.equal(await checkpoints.fileAt(first, 'new.js'), undefined, 'a file that did not exist then');
  const second = await checkpoints.snapshot('second request');
  fs.writeFileSync(path.join(cwd, 'app.js'), 'changed again\n');
  // Going back to before the first request: both requests' changes go.
  const result = await checkpoints.restore(first, 'first request');
  assert.deepEqual(result.restored.map(c => c.path).sort(), ['app.js', 'new.js']);
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'one\ntwo\n');
  assert.equal(fs.existsSync(path.join(cwd, 'new.js')), false);
  assert.equal(checkpoints.list.length, 0, 'the checkpoints from there on are dropped');
  assert.notEqual(second, first);
  await checkpoints.redo();
  assert.equal(fs.readFileSync(path.join(cwd, 'app.js'), 'utf8'), 'changed again\n', '/redo takes the rewind back');
});

test('rule files are listed with what applies, and one turned off for a folder stays out of the instructions', t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-rulelist-');
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'Run npm test after changes.');
  fs.mkdirSync(path.join(cwd, '.codico', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.codico', 'rules', 'style.md'), 'Use two spaces.');
  fs.writeFileSync(path.join(cwd, '.codico', 'rules', 'api.md'), '---\npaths: ["src/api/**"]\n---\nValidate input.');
  const context = new m.ProjectContext(cwd, ['src/api/users.ts']);
  const byName = Object.fromEntries(context.rules.map(r => [r.name, r]));
  assert.deepEqual(Object.keys(byName).sort(), ['.codico/rules/api.md', '.codico/rules/style.md', 'AGENTS.md']);
  assert.equal(byName['.codico/rules/api.md'].applies, true);
  assert.equal(byName['.codico/rules/api.md'].matched, 'src/api/users.ts');
  assert.deepEqual(byName['.codico/rules/api.md'].paths, ['src/api/**']);
  assert.equal(byName['AGENTS.md'].scope, 'project');

  m.updateWorkspaceSettings(cwd, { disabledRules: ['.codico/rules/style.md', 'AGENTS.md'] });
  assert.deepEqual(m.workspaceSettings(cwd).disabledRules, ['.codico/rules/style.md', 'AGENTS.md']);
  const off = new m.ProjectContext(cwd);
  assert.doesNotMatch(off.preamble, /Use two spaces|Run npm test/);
  assert.equal(off.rules.find(r => r.name === 'AGENTS.md').disabled, true);
  m.updateWorkspaceSettings(cwd, { disabledRules: [] });
  assert.equal(m.workspaceSettings(cwd).disabledRules, undefined, 'an empty list is removed');
  assert.match(new m.ProjectContext(cwd).preamble, /Use two spaces/);
  // Other settings of the folder stay.
  m.updateWorkspaceSettings(cwd, { mode: 'agent', approvals: ['edits'] });
  m.updateWorkspaceSettings(cwd, { disabledMcp: ['docs'] });
  assert.deepEqual(m.workspaceSettings(cwd), { mode: 'agent', disabledRules: undefined, approvals: ['edits'], commands: undefined, disabledMcp: ['docs'] });
});

test('a rule for some files is announced once, when a file it covers comes up', async t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-ruleevent-');
  fs.mkdirSync(path.join(cwd, '.codico', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.codico', 'rules', 'api.md'), '---\npaths: ["src/api/**"]\n---\nValidate input.');
  fs.mkdirSync(path.join(cwd, 'src', 'api'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'api', 'users.ts'), 'export {};\n');
  const events = [];
  let step = 0;
  const agent = new m.StandaloneAgent({ cwd, model: 'mock', project: new m.ProjectContext(cwd), onEvent: e => events.push(e),
    stream: async function* () {
      step++;
      if (step === 1) { yield { type: 'native_tool', call: { id: 'a', name: 'read_file', arguments: { filepath: 'src/api/users.ts' } } }; return; }
      yield { type: 'content', text: 'done' };
    } });
  await agent.run('look at the users api');
  await agent.run('and again');
  const rules = events.filter(e => e.type === 'rule');
  assert.deepEqual(rules.map(e => [e.text, e.argument]), [['.codico/rules/api.md', 'src/api/users.ts']]);
  assert.deepEqual(agent.touchedFiles, ['src/api/users.ts']);
  // A new agent for the same conversation (another mode or model) does not announce it again.
  const next = new m.StandaloneAgent({ cwd, model: 'mock', project: new m.ProjectContext(cwd), onEvent: e => events.push(e),
    stream: async function* () { yield { type: 'content', text: 'ok' }; } });
  next.carryOver(agent);
  await next.run('more');
  assert.equal(events.filter(e => e.type === 'rule').length, 1);
});

test('a one-off completion uses no tools and leaves the conversation alone', async t => {
  const cwd = tempDir(t, 'codico-complete-');
  let request;
  const agent = new m.StandaloneAgent({ cwd, model: 'mock', stream: async function* (history, tools) { request = { history, tools }; yield { type: 'content', text: ' name: no-var\nUse let. ' }; } });
  assert.equal(await agent.complete('write a rule', 'You write rules.'), 'name: no-var\nUse let.');
  assert.deepEqual(request.tools, []);
  assert.equal(request.history.length, 1);
  assert.equal(agent.history.length, 0);
});

test('pickers can filter as you type', async () => {
  const choices = [{ value: 1, label: 'Add a login page', hint: '2 days ago' }, { value: 2, label: 'Fix the build', hint: 'yesterday' }, { value: 3, label: 'Login tests', hint: 'today' }];
  assert.deepEqual(m.filterChoices(choices, 'login').map(c => c.value), [3, 1], 'a label that starts with it comes first');
  assert.deepEqual(m.filterChoices(choices, 'login TODAY').map(c => c.value), [3], 'every word, in label or hint');
  assert.deepEqual(m.filterChoices(choices, '').map(c => c.value), [1, 2, 3]);
  const input = new EventEmitter();
  let screen = '';
  const out = { write: s => { screen += s; return true; }, columns: 100 };
  const chosen = m.select(input, out, m.painter(false), { title: 'Which?', choices, filter: true });
  for (const ch of 'tests') { input.emit('keypress', ch, { name: ch }); }
  assert.match(screen, /› tests/);
  input.emit('keypress', undefined, { name: 'return' });
  assert.equal(await chosen, 3);
  // Without filtering, q still cancels.
  const plain = m.select(input, out, m.painter(false), { title: 'Which?', choices });
  input.emit('keypress', 'q', { name: 'q' });
  assert.equal(await plain, undefined);
});

test('conversations can be searched and starred', t => {
  const cwd = tempDir(t, 'codico-search-');
  const base = tempDir(t, 'codico-sessions-');
  const store = new m.SessionStore(cwd, base);
  const a = store.create('ollama/x');
  a.history.push({ role: 'user', content: 'Add a login page with OAuth' }, { role: 'assistant', content: 'Added login.html and the OAuth callback.' });
  store.save(a);
  const b = store.create('ollama/x');
  b.history.push({ role: 'user', content: 'Fix the flaky build' }, { role: 'assistant', content: 'The cache key was wrong.' });
  store.save(b);
  assert.deepEqual(store.search('oauth callback').map(s => s.id), [a.id]);
  assert.match(store.search('cache key')[0].excerpt, /cache key/);
  assert.deepEqual(store.search('nothing like this'), []);
  const updated = store.load(b.id).updatedAt;
  const loaded = store.load(b.id);
  loaded.starred = true;
  store.save(loaded, false);
  assert.equal(store.load(b.id).updatedAt, updated, 'starring does not make it the latest conversation');
  const listed = store.list().find(s => s.id === b.id);
  assert.equal(listed.starred, true);
  assert.equal(m.summarize(store.load(a.id)).title, 'Add a login page with OAuth');
  assert.equal(m.summarize(store.load(a.id)).requests, 1);
});

test('an MCP server that needs a sign-in: the browser flow with PKCE, then the token is sent and kept privately', async t => {
  isolatedHome(t);
  let base;
  const issued = { code: 'code-123', access: 'access-1' };
  let registered;
  let challenge;
  let tokenForm;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, base);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = (status, value, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') { return json(200, { resource: `${base}/mcp`, authorization_servers: [base] }); }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` });
      }
      if (url.pathname === '/register') { registered = JSON.parse(body); return json(201, { client_id: 'client-1' }); }
      if (url.pathname === '/authorize') {
        challenge = Object.fromEntries(url.searchParams);
        res.writeHead(302, { location: `${challenge.redirect_uri}?code=${issued.code}&state=${encodeURIComponent(challenge.state)}` });
        return res.end();
      }
      if (url.pathname === '/token') {
        tokenForm = Object.fromEntries(new URLSearchParams(body));
        return json(200, { access_token: issued.access, refresh_token: 'refresh-1', expires_in: 3600, token_type: 'Bearer' });
      }
      if (url.pathname === '/mcp') {
        if (req.headers.authorization !== `Bearer ${issued.access}`) {
          res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
          return res.end();
        }
        const msg = JSON.parse(body);
        if (msg.id === undefined) { res.writeHead(202); return res.end(); }
        const result = msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {} } : { tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }] };
        return json(200, { jsonrpc: '2.0', id: msg.id, result });
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  base = `http://127.0.0.1:${server.address().port}`;
  const cwd = tempDir(t, 'codico-oauth-');
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { url: `${base}/mcp` } } }));

  assert.match(await m.probeChallenge(`${base}/mcp`), /resource_metadata=/);
  assert.deepEqual(m.parseChallenge(`Bearer resource_metadata="${base}/x", scope="read write"`), { resourceMetadata: `${base}/x`, scope: 'read write' });
  const mcp = new m.StdioMcp(cwd, async () => true);
  t.after(() => mcp.close());
  const issues = await mcp.connect(m.loadMcpConfig(cwd));
  assert.match(issues[0], /needs you to sign in/);
  assert.equal(mcp.statuses[0].state, 'sign-in');

  const opened = [];
  const problem = await mcp.signIn('docs', { open: url => { opened.push(url); fetch(url).catch(() => undefined); }, timeoutMs: 10_000 });
  assert.equal(problem, undefined);
  assert.equal(mcp.statuses[0].state, 'connected');
  assert.deepEqual(mcp.tools.map(x => `${x.server}/${x.name}`), ['docs/search']);
  assert.equal(opened.length, 1);
  assert.equal(registered.token_endpoint_auth_method, 'none');
  assert.match(registered.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(challenge.code_challenge_method, 'S256');
  assert.equal(challenge.resource, `${base}/mcp`);
  assert.equal(tokenForm.grant_type, 'authorization_code');
  assert.equal(tokenForm.resource, `${base}/mcp`);
  const expected = crypto.createHash('sha256').update(tokenForm.code_verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(challenge.code_challenge, expected, 'the verifier matches the challenge (PKCE)');
  assert.equal(m.storedToken(`${base}/mcp`).accessToken, 'access-1');
  assert.equal(await m.accessToken(`${base}/mcp/`), 'access-1', 'a trailing slash is the same server');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(path.dirname(process.env.CODICO_CONFIG), 'mcp-auth.json')).mode & 0o777, 0o600);
  }
  assert.equal(m.forgetToken(`${base}/mcp`), true);
  assert.equal(m.storedToken(`${base}/mcp`), undefined);
  assert.equal(m.forgetToken(`${base}/mcp`), false);
});

test('a sign-in can be stopped while it waits for the browser', async t => {
  isolatedHome(t);
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url.startsWith('/.well-known/oauth-authorization-server')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` }));
    }
    if (req.url === '/register') { res.writeHead(201, { 'content-type': 'application/json' }); return res.end('{"client_id":"c"}'); }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  const controller = new AbortController();
  const pending = m.signIn(`http://127.0.0.1:${server.address().port}/mcp`, '', { open: () => setTimeout(() => controller.abort(), 20), signal: controller.signal });
  await assert.rejects(pending, /cancelled/);
});

test('MCP servers: status, a log, turned off for the folder, started again from /mcp', async t => {
  // The servers run in the folder: they stop before it is removed (Windows cannot remove a folder in use).
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-mcpstatus-'));
  let mcp;
  t.after(async () => {
    await mcp?.close();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const script = path.join(cwd, 'server.js');
  fs.writeFileSync(script, `
    const rl = require('readline').createInterface({ input: process.stdin });
    console.error('server starting');
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      const result = msg.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {} } : { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    });`);
  const configs = [
    { name: 'local', command: process.execPath, args: [script], env: {} },
    { name: 'quiet', command: process.execPath, args: [script], env: {} },
    { name: 'refused', command: process.execPath, args: [script], env: {} },
  ];
  mcp = new m.StdioMcp(cwd, async (_kind, description) => !description.includes('refused'), new Set(['quiet']));
  const issues = await mcp.connect(configs);
  assert.deepEqual(issues, ['MCP server refused not approved']);
  const states = Object.fromEntries(mcp.statuses.map(s => [s.name, s.state]));
  assert.deepEqual(states, { local: 'connected', quiet: 'off', refused: 'denied' });
  assert.equal(mcp.statuses.find(s => s.name === 'local').tools, 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(mcp.log('local').some(line => /server starting/.test(line)), 'stderr is kept in the log');
  assert.ok(mcp.log('local').some(line => /connected, 1 tool/.test(line)));
  await mcp.stop('local');
  assert.equal(mcp.statuses.find(s => s.name === 'local').state, 'off');
  assert.deepEqual(mcp.tools, []);
  // Chosen in /mcp: started even though it is off for the folder, without asking again.
  assert.deepEqual(await mcp.connect([configs[1]], true), []);
  assert.equal(mcp.statuses.find(s => s.name === 'quiet').state, 'connected');
  assert.equal(await mcp.restart('quiet'), undefined);
  assert.deepEqual(mcp.tools.map(x => x.server), ['quiet']);
  assert.match(await mcp.restart('nope'), /No MCP server named nope/);
});

test('notifications: the terminal\'s own where it has one, else the system\'s', () => {
  assert.deepEqual(m.notificationFor('Codico', 'Done', { TERM_PROGRAM: 'iTerm.app' }, 'darwin'), { sequence: '\x1b]9;Codico: Done\x07' });
  assert.match(m.notificationFor('Codico', 'a;b', { TERM_PROGRAM: 'WezTerm' }, 'linux').sequence, /^\x1b\]777;notify;Codico;a,b\x07$/);
  assert.match(m.notificationFor('Codico', 'Done', { KITTY_WINDOW_ID: '1' }, 'linux').sequence, /^\x1b\]99;/);
  const mac = m.notificationFor('Codico "x"', 'Done', {}, 'darwin').command;
  assert.equal(mac.file, 'osascript');
  assert.equal(m.notificationFor('Codico', 'Done', {}, 'linux').command.file, 'notify-send');
  const windows = m.notificationFor('Codico', 'Needs <you> & "approval"', {}, 'win32').command;
  assert.match(windows.file, /powershell/i);
  assert.ok(windows.args.includes('-EncodedCommand'));
  const script = Buffer.from(windows.args[windows.args.length - 1], 'base64').toString('utf16le');
  assert.match(script, /ToastNotificationManager/);
  assert.doesNotMatch(script, /<you>/, 'text is escaped in the toast XML');
  assert.doesNotMatch(m.notificationFor('Co\x1b]0;x\x07dico', 'a\nb', { TERM_PROGRAM: 'iTerm.app' }, 'darwin').sequence.slice(1, -1), /[\x00-\x1f]/,
    'control characters cannot break out of the sequence');
});

test('clickable paths, request labels and the task list summary', () => {
  const cwd = path.resolve(os.tmpdir(), 'codico project');
  assert.equal(m.hyperlink('a.js', 'file:///x/a.js'), '\x1b]8;;file:///x/a.js\x07a.js\x1b]8;;\x07');
  assert.equal(m.hyperlink('a.js', undefined), 'a.js');
  assert.equal(m.hyperlink('a.js', 'file:///x\x1b'), 'a.js', 'a URL with control characters is not linked');
  assert.equal(m.stripAnsi(m.hyperlink('a.js', 'file:///x/a.js')), 'a.js', 'links take no room');
  assert.match(m.fileLink(cwd, 'src/a b#1.js', 'vscode'), /^vscode:\/\/file\/[^/].*codico%20project\/src\/a%20b%231\.js$/, 'one slash after file, on every system');
  assert.equal(m.fileLink(cwd, 'src/a.js', 'file'), require('node:url').pathToFileURL(path.join(cwd, 'src', 'a.js')).href);
  assert.equal(m.fileLink(cwd, '../outside.js', 'file'), undefined, 'only files in the folder');
  assert.equal(m.requestLabel('add   a\nlogin page'), 'add a login page');
  assert.equal(m.requestLabel('The user approved the plan above. Carry it out now'), 'Carry out the plan');
  assert.equal(m.requestLabel('You are a task planner...', '/plan add tests'), '/plan add tests', 'what was typed comes first');
  assert.equal(m.requestLabel('x'.repeat(150)).length, 100);
  assert.equal(m.requestLabel('evil\x1b[2Jtext'), 'evil[2Jtext');
  assert.equal(m.todoSummary([{ status: 'done', text: 'Read' }, { status: 'active', text: 'Write   tests' }, { status: 'pending', text: 'Run' }]), '1/3 done · now: Write tests');
  assert.equal(m.todoSummary([{ status: 'done', text: 'a' }, { status: 'failed', text: 'b' }]), '1/2 done · 1 failed');
});

test('the plan model and the new settings', t => {
  isolatedHome(t);
  const o = m.parseCliArgs(['chat', '--plan-model', 'direct:anthropic/claude-opus-5-5']);
  assert.equal(o.planModel, 'direct:anthropic/claude-opus-5-5');
  assert.equal(o.planModelExplicit, true);
  m.setUserConfig('planModel', 'ollama/qwen3');
  m.setUserConfig('links', 'file');
  assert.throws(() => m.setUserConfig('links', 'sometimes'), /vscode|file|off/);
  assert.deepEqual(m.loadUserConfig().config, { planModel: 'ollama/qwen3', links: 'file' });
  m.setUserConfig('planModel', undefined);
  assert.equal(m.loadUserConfig().config.planModel, undefined);
  assert.ok(m.CONFIG_KEYS.planModel && m.CONFIG_KEYS.links);
});

test('the task list is pinned above the input box', () => {
  const fake = () => { const s = new EventEmitter(); s.columns = 80; s.rows = 30; s.isTTY = true; s.writes = []; s.write = t => { s.writes.push(String(t)); return true; }; return s; };
  const out = fake(), err = fake();
  const footer = new m.Footer(out, err, m.painter(false), () => ({ line: '', cursor: 0 }));
  let rows = [];
  footer.todo = () => rows;
  footer.attach();
  const plain = out.writes.join('');
  rows = ['☰ Tasks 1/3 done · now: Write tests'];
  footer.render();
  const drawn = out.writes.join('');
  footer.detach();
  assert.doesNotMatch(plain, /Tasks/);
  assert.match(m.stripAnsi(drawn), /☰ Tasks 1\/3 done · now: Write tests/);
  assert.match(drawn, /\x1b\[1;24r/, 'the task row takes one more row from the transcript (30 rows, 5 for the box, 1 for the list)');
});

test('--version and --help do not wait for piped input that stays open', async () => {
  for (const flag of ['--version', '--help']) {
    const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js'), flag], { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    const code = await new Promise(resolve => child.on('exit', resolve));
    clearTimeout(timer);
    assert.equal(code, 0, flag);
  }
});

test('checkpoints taken at the same time wait for each other: none is missing', { skip: !hasGit && 'git is not installed' }, async t => {
  isolatedHome(t);
  const cwd = tempDir(t, 'codico-together-');
  for (let i = 0; i < 300; i++) { fs.writeFileSync(path.join(cwd, `file${i}.txt`), `${i}\n`); }
  const checkpoints = new m.Checkpoints(cwd);
  const first = await checkpoints.snapshot('before');
  // A continued conversation counts its changes while the person already asks for a diff or sends a request:
  // both record the folder, with one git index between them.
  for (let round = 0; round < 6; round++) {
    fs.writeFileSync(path.join(cwd, 'file0.txt'), `changed ${round}\n`);
    fs.writeFileSync(path.join(cwd, `new${round}.txt`), 'x\n');
    const [stats, diff, next, now] = await Promise.all([checkpoints.statsSince(first), checkpoints.diffSince(first), checkpoints.snapshot(`request ${round}`), checkpoints.now()]);
    assert.equal(stats?.files.length, round + 2, `round ${round}: the count`);
    assert.match(diff ?? '', new RegExp(`\\+changed ${round}`), `round ${round}: the diff`);
    assert.match(next ?? '', /^[0-9a-f]{40}/, `round ${round}: the checkpoint of the request`);
    assert.match(now ?? '', /^[0-9a-f]{40}/);
  }
  assert.equal(checkpoints.list.length, 7);
});
