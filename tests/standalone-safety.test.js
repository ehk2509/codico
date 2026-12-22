'use strict';
// What keeps an agent within bounds: the operating system's sandbox for commands nobody approved, and
// budgets that stop a request (or one agent of a team) before it uses more than it may.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

const tempDir = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A workspace whose commands are approved without asking (`asked`: as if on the card), and run as the sandbox setting says. */
function workspace(t, setting, asked = false) {
  const cwd = tempDir(t, 'codico-sandbox-');
  const space = new m.NodeWorkspace(cwd, 'all', async () => true, async () => ({ approved: true, asked }));
  space.sandbox = attended => m.commandBox({ setting, network: true }, space.cwd, attended);
  return { cwd, run: command => space.execute({ type: 'run_terminal', command }, new AbortController().signal) };
}

test('a command nobody approved runs in the sandbox: it writes in the project, not elsewhere', async t => {
  if (await m.sandboxMissing()) { t.skip('no sandbox on this computer'); return; }
  const outside = path.join(os.homedir(), `.codico-sandbox-probe-${process.pid}`);
  t.after(() => fs.rmSync(outside, { force: true }));
  const { cwd, run } = workspace(t, 'unattended');
  const inside = await run(`echo kept > inside.txt && echo escaped > "${outside}"`);
  assert.match(inside, /^Exit code: [1-9]\d* \(sandboxed\)/);
  assert.equal(fs.readFileSync(path.join(cwd, 'inside.txt'), 'utf8'), 'kept\n');
  assert.equal(fs.existsSync(outside), false, 'nothing was written outside the project');
  assert.match(inside, /\[Sandbox\] This command ran in Codico's sandbox/, 'the model is told why it failed');
  assert.match(m.summarizeResult('run_terminal', inside, false).summary, /^Exited with code \d+ · in the sandbox$/);
  const ok = await run('echo fine');
  assert.match(ok, /^Exit code: 0 \(sandboxed\)\nfine/);
  assert.equal(m.summarizeResult('run_terminal', ok, true).summary, '1 line of output · in the sandbox');
  // Folders that hold keys cannot be read, whatever is in them: Linux shows them empty, macOS refuses to read them.
  if (fs.existsSync(path.join(os.homedir(), '.ssh'))) {
    assert.match(await run('ls -A ~/.ssh 2>/dev/null | wc -l'), /^Exit code: 0 \(sandboxed\)\n\s*0\s*$/);
  }
});

test('a command a person approved runs as they would run it; "always" confines it too, "off" never', async t => {
  const approved = workspace(t, 'unattended', true);
  assert.match(await approved.run('echo mine'), /^Exit code: 0\nmine/);
  const off = workspace(t, 'off');
  assert.match(await off.run('echo free'), /^Exit code: 0\nfree/);
  const always = workspace(t, 'always', true);
  const result = await always.run('echo boxed');
  if (await m.sandboxMissing()) { assert.match(result, /^Not run: every command must run in the sandbox/); }
  else { assert.match(result, /^Exit code: 0 \(sandboxed\)\nboxed/); }
});

/** A model that lists the folder at every step and reports what each answer cost. */
const spending = (tokens, costUsd) => async function* () {
  yield { type: 'native_tool', call: { id: `c${Math.random()}`, name: 'list_directory', arguments: { dirpath: '.' } } };
  yield { type: 'usage', promptTokens: tokens - 50, completionTokens: 50, costUsd };
  yield { type: 'finish', reason: 'tool_calls' };
};

test('a request stops at its budget of tokens or dollars, and says so in a way the chat offers to go on from', async t => {
  const tokens = m.createCodicoAgent({ cwd: tempDir(t, 'codico-budget-'), model: 'm', budget: { tokens: 1000 }, stream: spending(600, 0) });
  await assert.rejects(tokens.run('work'), /^Error: Stopped: this request has used 1\.2k tokens, its budget is 1\.0k\. The task may be incomplete\.$/);
  assert.deepEqual(tokens.spent, { tokens: 1200, costUsd: 0 });
  const friendly = m.friendlyError('Stopped: this request has used 1.2k tokens, its budget is 1.0k. The task may be incomplete.', 'm', '');
  assert.equal(friendly.budgetLimit, true);
  assert.match(friendly.title, /has used 1\.2k tokens, its budget is 1\.0k/);
  const dollars = m.createCodicoAgent({ cwd: tempDir(t, 'codico-budget-'), model: 'm', budget: { costUsd: 0.05 }, stream: spending(100, 0.02) });
  await assert.rejects(dollars.run('work'), /this request has cost \$0\.06, its budget is \$0\.05\./);
  // Each request starts afresh, with the budget it is given then.
  dollars.budget = { costUsd: 1 };
  const turns = [];
  const fresh = m.createCodicoAgent({ cwd: tempDir(t, 'codico-budget-'), model: 'm', budget: { tokens: 5000 },
    stream: async function* () { turns.push(1); yield { type: 'usage', promptTokens: 3000, completionTokens: 10 }; yield { type: 'content', text: 'Done.' }; } });
  assert.equal(await fresh.run('one'), 'Done.');
  assert.equal(await fresh.run('two'), 'Done.', 'the second request has its own budget');
});

test('an agent of a team that used its budget is stopped, not failed, and the lead is told how to go on', async t => {
  const cwd = tempDir(t, 'codico-budget-team-');
  const home = tempDir(t, 'codico-budget-home-');
  const team = new m.Team({
    checkpoints: new m.Checkpoints(cwd, path.join(home, 'store')), folder: path.join(home, 'agents'), most: () => 2, model: () => 'm',
    runner: () => ({ steer() {}, takePendingSteers: () => [], run: async () => { throw new Error('Stopped: this request has used 310k tokens, its budget is 300k. The task may be incomplete.'); } }),
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
  });
  t.after(() => team.close());
  await team.run({ type: 'team', action: 'start', role: 'explorer', name: 'look', text: 'look around' }, new AbortController().signal);
  const report = await team.run({ type: 'team', action: 'wait' }, new AbortController().signal);
  assert.match(report, /### look \(explorer\): stopped: it has used 310k tokens, its budget is 300k \(a message gives it another\)/);
});

test('the settings for the sandbox and the budgets are checked before they are kept', t => {
  const file = path.join(tempDir(t, 'codico-safety-config-'), 'config.json');
  assert.equal(m.setUserConfig('tokenBudget', '500k', file).tokenBudget, 500000);
  assert.equal(m.setUserConfig('agentTokenBudget', '300_000', file).agentTokenBudget, 300000);
  assert.equal(m.setUserConfig('costBudget', '$2.5', file).costBudget, 2.5);
  assert.equal(m.setUserConfig('sandbox', 'always', file).sandbox, 'always');
  assert.equal(m.setUserConfig('sandboxNetwork', 'false', file).sandboxNetwork, false);
  assert.deepEqual(m.setUserConfig('sandboxWritable', '~/.local, /opt/data', file).sandboxWritable, ['~/.local', '/opt/data']);
  assert.throws(() => m.setUserConfig('tokenBudget', '12', file), /1000 or more/);
  assert.throws(() => m.setUserConfig('costBudget', '-1', file), /above 0/);
  assert.throws(() => m.setUserConfig('sandbox', 'sometimes', file), /unattended, always or off/);
  assert.throws(() => m.setUserConfig('sandboxWritable', 'relative/folder', file), /whole paths/);
});
