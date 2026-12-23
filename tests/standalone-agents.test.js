'use strict';
// Agents that work side by side: each in a copy of the project, its work brought back file by file.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const needsGit = { skip: !hasGit && 'git is not installed' };
/** Folders and teams, undone in the reverse order of their making: a team goes before its folders. */
const undo = new WeakMap();
const later = (t, step) => {
  if (!undo.has(t)) { const steps = []; undo.set(t, steps); t.after(async () => { for (const next of steps.reverse()) { await next(); } }); }
  undo.get(t).push(step);
};
const tempDir = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  later(t, async () => {
    // Windows can hold a folder for a moment after git is done in it.
    for (let attempt = 0; attempt < 20; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { await new Promise(resolve => setTimeout(resolve, 250)); }
    }
  });
  return dir;
};
const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join('');

/** A project with some files, its checkpoints, and a place for the copies. */
function project(t, files = {}) {
  const cwd = tempDir(t, 'codico-project-');
  const home = tempDir(t, 'codico-agents-');
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true }); fs.writeFileSync(path.join(cwd, name), text); };
  for (const [name, text] of Object.entries({ 'a.txt': lines(1, 20), 'src/b.js': 'let b = 1;\n', 'old.txt': 'to go\n', ...files })) { write(name, text); }
  const checkpoints = new m.Checkpoints(cwd, path.join(home, 'store'));
  const read = name => fs.readFileSync(path.join(cwd, name), 'utf8');
  return { cwd, home, write, read, checkpoints, copy: (name, from) => m.ProjectCopy.create(checkpoints, path.join(home, 'agents', name), from) };
}
const anyFile = () => undefined;

test('a copy starts from the project as it is, without its secrets and its .git', needsGit, async t => {
  const p = project(t, { '.env': 'KEY=secret\n', '.gitignore': 'ignored.txt\n', 'ignored.txt': 'x\n', 'package.json': '{}', 'node_modules/dep/index.js': 'module.exports = 1;\n' });
  cp.execFileSync('git', ['init', '-q'], { cwd: p.cwd });
  const before = fs.readdirSync(path.join(p.cwd, '.git')).sort();
  const copy = await p.copy('one');
  assert.ok(!('error' in copy), copy.error);
  const inCopy = name => fs.existsSync(path.join(copy.folder, name));
  assert.deepEqual(['a.txt', 'src/b.js', '.gitignore', '.env', 'ignored.txt'].map(inCopy), [true, true, true, false, false]);
  assert.equal(cp.execFileSync(process.execPath, ['-e', 'console.log(require("dep"))'], { cwd: copy.folder, encoding: 'utf8' }).trim(), '1', 'installed packages can be used');
  assert.deepEqual(fs.readdirSync(path.join(p.cwd, '.git')).sort(), before, 'the project\'s own repository is as it was');
  assert.equal(cp.execFileSync('git', ['remote'], { cwd: copy.folder, encoding: 'utf8' }), '', 'nothing to push to');
  assert.deepEqual((await copy.changes()).files, [], 'the linked packages are no change');
  await copy.remove();
  assert.equal(fs.existsSync(copy.folder), false);
  assert.ok(fs.existsSync(path.join(p.cwd, 'node_modules/dep/index.js')), 'the project\'s packages are still there');
});

test('two agents change the same file in different places, one a new and one an old file: all of it comes together', needsGit, async t => {
  const p = project(t);
  const [one, two] = [await p.copy('one'), await p.copy('two')];
  const edit = (copy, name, change) => fs.writeFileSync(path.join(copy.folder, name), change(fs.readFileSync(path.join(copy.folder, name), 'utf8')));
  edit(one, 'a.txt', text => text.replace('line 2\n', 'line 2, by one\n'));
  fs.mkdirSync(path.join(one.folder, 'new'));
  fs.writeFileSync(path.join(one.folder, 'new', 'é file.bin'), Buffer.from([0, 255, 1, 2]));
  edit(two, 'a.txt', text => text.replace('line 19\n', ''));
  fs.rmSync(path.join(two.folder, 'old.txt'));
  p.write('src/b.js', 'let b = 2; // by the person meanwhile\n');
  const changes = await one.changes();
  assert.deepEqual(changes.files.map(f => [f.path, f.added, f.removed]).sort(), [['a.txt', 1, 1], ['new/é file.bin', 0, 0]]);
  assert.match(changes.patch, /\+line 2, by one/);
  assert.deepEqual((await one.bringIn(anyFile)).files.sort(), ['a.txt', 'new/é file.bin']);
  assert.deepEqual((await two.bringIn(anyFile)).files.sort(), ['a.txt', 'old.txt']);
  assert.equal(p.read('a.txt'), lines(1, 20).replace('line 2\n', 'line 2, by one\n').replace('line 19\n', ''));
  assert.deepEqual(fs.readFileSync(path.join(p.cwd, 'new', 'é file.bin')), Buffer.from([0, 255, 1, 2]), 'bytes stay bytes');
  assert.equal(fs.existsSync(path.join(p.cwd, 'old.txt')), false);
  assert.equal(p.read('src/b.js'), 'let b = 2; // by the person meanwhile\n');
  // The agent goes on: only what is new since then comes in.
  assert.deepEqual((await one.changes()).files, []);
  edit(one, 'a.txt', text => text + 'line 21\n');
  assert.deepEqual((await one.bringIn(anyFile)).files, ['a.txt']);
  assert.match(p.read('a.txt'), /line 2, by one[\s\S]*line 18\nline 20\nline 21\n$/);
  await Promise.all([one.remove(), two.remove()]);
});

test('a conflict brings nothing in; the copy catches up with marks to resolve, and then it comes in', needsGit, async t => {
  const p = project(t);
  const copy = await p.copy('one');
  fs.writeFileSync(path.join(copy.folder, 'a.txt'), lines(1, 20).replace('line 5\n', 'line 5, agent\n'));
  fs.writeFileSync(path.join(copy.folder, 'fine.txt'), 'no conflict here\n');
  p.write('a.txt', lines(1, 20).replace('line 5\n', 'line 5, person\n').replace('line 15\n', 'line 15, person\n'));
  assert.deepEqual(await copy.bringIn(anyFile), { conflicts: ['a.txt'] });
  assert.equal(fs.existsSync(path.join(p.cwd, 'fine.txt')), false, 'all or nothing');
  assert.match(p.read('a.txt'), /line 5, person/);
  assert.deepEqual(await copy.catchUp(), ['a.txt']);
  const marked = fs.readFileSync(path.join(copy.folder, 'a.txt'), 'utf8');
  assert.match(marked, /<<<<<<< the project now[\s\S]*=======[\s\S]*>>>>>>> the agent[\s\S]*line 15, person/);
  fs.writeFileSync(path.join(copy.folder, 'a.txt'), marked.replace(/<<<<<<<[\s\S]*?>>>>>>> [^\n]*\n/, 'line 5, both\n'));
  assert.deepEqual((await copy.bringIn(anyFile)).files.sort(), ['a.txt', 'fine.txt']);
  assert.equal(p.read('a.txt'), lines(1, 20).replace('line 5\n', 'line 5, both\n').replace('line 15\n', 'line 15, person\n'));
  // A file the person's rules protect stays out.
  fs.writeFileSync(path.join(copy.folder, 'locked.txt'), 'x');
  const guarded = await copy.bringIn(file => { if (file === 'locked.txt') { throw new Error('Protected'); } });
  assert.deepEqual(guarded, { files: [], refused: ['locked.txt'] });
  await copy.remove();
});

test('a copy can start from another one\'s work, and /undo takes back what came in', needsGit, async t => {
  const p = project(t);
  await p.checkpoints.snapshot('the request');
  const dev = await p.copy('dev');
  fs.writeFileSync(path.join(dev.folder, 'src/b.js'), 'let b = 2;\n');
  const tester = await p.copy('tester', dev);
  assert.equal(fs.readFileSync(path.join(tester.folder, 'src/b.js'), 'utf8'), 'let b = 2;\n');
  fs.writeFileSync(path.join(tester.folder, 'b.test.js'), 'test\n');
  assert.deepEqual((await tester.changes()).files.map(f => f.path), ['b.test.js'], 'only its own work counts as its');
  await dev.bringIn(anyFile);
  await tester.bringIn(anyFile);
  assert.deepEqual([p.read('src/b.js'), p.read('b.test.js')], ['let b = 2;\n', 'test\n']);
  await p.checkpoints.undo();
  assert.equal(p.read('src/b.js'), 'let b = 1;\n');
  assert.equal(fs.existsSync(path.join(p.cwd, 'b.test.js')), false);
  await Promise.all([dev.remove(), tester.remove()]);
});

/** A team whose agents follow a script instead of a model: `act(agent, folder, text)` does the work and gives the report. */
function makeTeam(t, p, act, options = {}) {
  const said = [];
  const runners = [];
  const host = {
    checkpoints: p.checkpoints, folder: path.join(p.home, 'agents'), most: () => options.most ?? 4, model: role => `model-for-${role}`,
    runner(agent, folder, onEvent) {
      const runner = {
        pending: [], folder,
        steer(text) { runner.pending.push(text); },
        takePendingSteers() { return runner.pending.splice(0); },
        async run(text, signal) {
          onEvent({ type: 'toolStart', callId: 'c', tool: 'write_file', text: 'a file' });
          onEvent({ type: 'usage', promptTokens: 100, completionTokens: 10, costUsd: 0.001 });
          const report = await act(agent, folder, text, signal, runner);
          onEvent({ type: 'toolResult', callId: 'c', tool: 'write_file', text: 'Wrote it', ok: true });
          if (signal.aborted) { throw new Error('Agent stopped'); }
          return report;
        },
      };
      runners.push(runner);
      return runner;
    },
    approve: async () => options.approve ?? { approved: true },
    allowed: file => { if (file.startsWith('.env')) { throw new Error('Protected path'); } },
    brought: files => said.push(['brought', files]), changed: () => {}, say: (agent, what) => said.push([agent.name, what]),
  };
  const made = new m.Team(host);
  later(t, () => made.close());
  return { team: made, said, runners };
}
const call = (team, args, signal = new AbortController().signal) => team.run({ type: 'team', ...args }, signal);
const slowly = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a team: agents work at the same time, report, and their work comes in; a conflict goes back to the agent', needsGit, async t => {
  const p = project(t);
  let go;
  const gate = new Promise(resolve => { go = resolve; });
  const { team, said } = makeTeam(t, p, async (agent, folder, text) => {
      await gate;
      if (agent.name === 'one') { fs.writeFileSync(path.join(folder, 'a.txt'), lines(1, 20).replace('line 3\n', 'line 3, one\n')); return 'One changed a.txt.'; }
      if (/resolve/.test(text)) { const file = path.join(folder, 'a.txt'); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/<<<<<<<[\s\S]*?>>>>>>> [^\n]*\n/, 'line 3, both\n')); return 'Resolved.'; }
      fs.writeFileSync(path.join(folder, 'a.txt'), lines(1, 20).replace('line 3\n', 'line 3, two\n'));
      fs.writeFileSync(path.join(folder, 'two.txt'), 'two\n');
      return 'Two changed a.txt and added two.txt.';
    });
  assert.match(await call(team, { action: 'start', role: 'developer', name: 'One', text: 'Change line 3' }), /^\[team start\] Started one \(developer\)/);
  assert.match(await call(team, { action: 'start', name: 'two', text: 'Change line 3 too' }), /Started two \(developer\)/);
  assert.equal(team.busy.length, 2);
  assert.match(team.unfinished(), /one, two are still working/);
  go();
  const waited = await call(team, { action: 'wait' });
  assert.match(waited, /They have finished\.[\s\S]*### one \(developer\): finished\nChanged: a\.txt \+1 -1\nReport:\nOne changed a\.txt\.[\s\S]*### two/);
  assert.equal(team.unfinished(), undefined);
  assert.match(await call(team, { action: 'changes', worker: 'two' }), /two, 2 files:\n```diff[\s\S]*\+line 3, two/);
  assert.match(await call(team, { action: 'merge', worker: 'one' }), /Brought in one's work: a\.txt\n/);
  const conflict = await call(team, { action: 'merge', worker: 'two' });
  assert.match(conflict, /Not brought in: it conflicts with what is in the project now, in a\.txt\. Nothing was changed there\. two's copy now has/);
  assert.equal(fs.existsSync(path.join(p.cwd, 'two.txt')), false);
  assert.match(await call(team, { action: 'message', worker: 'two', text: 'resolve the conflict marks' }), /Sent to two/);
  await call(team, { action: 'wait', workers: ['two'] });
  assert.match(await call(team, { action: 'merge', worker: 'two' }), /Brought in two's work: (a\.txt, two\.txt|two\.txt, a\.txt)/);
  assert.equal(p.read('a.txt'), lines(1, 20).replace('line 3\n', 'line 3, both\n'));
  assert.equal(p.read('two.txt'), 'two\n');
  assert.deepEqual(said.filter(([, what]) => what === 'ended').map(([name]) => name).sort(), ['one', 'two', 'two']);
  const one = team.find('one');
  assert.deepEqual([one.tokens, one.steps, one.model, one.merged], [{ in: 100, out: 10 }, 1, 'model-for-developer', true]);
  assert.deepEqual(one.talk.blocks.map(block => block.kind), ['you', 'step']);
});

test('a team keeps to its limits, explains what it cannot do, and stops when asked', needsGit, async t => {
  const p = project(t);
  const { team, runners } = makeTeam(t, p, async (agent, folder, text, signal) => {
    if (agent.role === 'explorer') { assert.equal(folder, p.cwd, 'one that reads works in the project itself'); return 'Found it.'; }
    await new Promise(resolve => { signal.addEventListener('abort', resolve); setTimeout(resolve, 5000); });
    return 'never';
  }, { most: 1 });
  assert.match(await call(team, { action: 'start', text: '' }), /ERROR: give the agent its task/);
  assert.match(await call(team, { action: 'merge', worker: 'nobody' }), /ERROR: no agent "nobody"\. None has been started/);
  assert.match(await call(team, { action: 'start', name: 'slow', text: 'take long' }), /Started slow/);
  assert.match(await call(team, { action: 'start', text: 'another' }), /ERROR: 1 agents are working, the most allowed at once/);
  assert.match(await call(team, { action: 'merge', worker: 'slow' }), /ERROR: slow is still working: wait for it first/);
  // A message from the person ends a wait, so that the lead reads it.
  setTimeout(() => team.nudge(), 100);
  assert.match(await call(team, { action: 'wait', timeout_seconds: 30 }), /The user has sent a message, which follows/);
  // While it works, a message is read at its next step.
  team.message(team.find('slow'), 'and hurry');
  assert.deepEqual(runners[0].pending, ['and hurry']);
  team.stop(team.find('slow'));
  assert.match(await call(team, { action: 'wait' }), /### slow \(developer\): stopped/);
  assert.match(await call(team, { action: 'start', role: 'explorer', name: 'look', text: 'look around' }), /Started look \(explorer\)/);
  assert.match(await call(team, { action: 'wait', workers: ['look'] }), /### look \(explorer\): finished\nReport:\nFound it\./);
  assert.match(await call(team, { action: 'merge', worker: 'look' }), /look only reads: there is nothing to bring in/);
  assert.equal(m.TEAM_DEFINITION.name, 'team');
  assert.deepEqual(m.leadPrompt(3).match(/At most 3 work at once/)?.length, 1);
});

test('work that never came in is kept as a patch, also from a Codico that ended without tidying up', needsGit, async t => {
  const p = project(t);
  const { team } = makeTeam(t, p, async (agent, folder) => { fs.writeFileSync(path.join(folder, 'kept.txt'), 'kept\n'); return 'done'; });
  await call(team, { action: 'start', name: 'keeper', text: 'write kept.txt' });
  await call(team, { action: 'wait' });
  const kept = await team.close();
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(kept[0].patch, 'utf8'), /\+\+\+ b\/kept\.txt\n@@ -0,0 \+1 @@\n\+kept/);
  assert.deepEqual(fs.readdirSync(path.join(p.home, 'agents')).filter(name => !name.endsWith('.patch')), [], 'the copy is gone');
  // A copy whose Codico died: found the next time agents start.
  const copy = await m.ProjectCopy.create(p.checkpoints, path.join(p.home, 'agents', 'orphan-1234'));
  fs.writeFileSync(path.join(copy.folder, 'orphan.txt'), 'left behind\n');
  fs.writeFileSync(copy.folder + '.json', JSON.stringify({ pid: 2 ** 22 + 7, cwd: p.cwd, store: p.checkpoints.store, name: 'orphan' }));
  const { team: next } = makeTeam(t, p, async () => 'ok');
  await call(next, { action: 'start', name: 'fresh', text: 'anything' });
  const patches = fs.readdirSync(path.join(p.home, 'agents')).filter(name => /orphan\.patch$/.test(name));
  assert.equal(patches.length, 1);
  assert.match(fs.readFileSync(path.join(p.home, 'agents', patches[0]), 'utf8'), /\+left behind/);
  assert.equal(fs.existsSync(copy.folder), false);
});

test("a copy's git work runs one at a time: counting its files at the same moment does not leave its patch empty", needsGit, async t => {
  const p = project(t);
  const copy = await p.copy('raced');
  later(t, () => copy.remove());
  // Enough new files for staging them to take a moment
  for (let i = 0; i < 300; i++) { fs.writeFileSync(path.join(copy.folder, `raced-${i}.txt`), `raced ${i}\n`); }
  // Counts of the agent's files and its work kept as a patch, all at once
  for (const { patch, files } of await Promise.all(Array.from({ length: 6 }, () => copy.changes()))) {
    assert.equal(files.length, 300);
    assert.match(patch, /\+\+\+ b\/raced-299\.txt\n@@ -0,0 \+1 @@\n\+raced 299/);
  }
});

test('the team tool: roles of the CLI are kept, and its results read well in the transcript', () => {
  const parsed = m.toolArgument ? m.toolArgument({ type: 'team', action: 'start', roleName: 'explorer', text: 'look\nmore' }) : '';
  assert.equal(parsed, 'start explorer: look');
  const { summary } = m.summarizeResult('team', '[team start] Started backend (developer). Start the other independent parts now', true);
  assert.equal(summary, 'Started backend (developer).');
  assert.equal(m.summarizeResult('team', '[team merge] ERROR: no agent "x".', false).summary, 'no agent "x".');
});

test('codico agent --team: the agents work, and --json says how each ended', needsGit, async t => {
  const { fakeModel } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (/^Lead a team for this task/.test(said)) {
      return [{ tool: ['team', { action: 'start', role: 'writer', name: 'notes', text: 'Write NOTES.md.' }] }, { tool: ['team', { action: 'wait' }] },
        { tool: ['team', { action: 'merge', worker: 'notes' }] }, { text: 'Done with the team.' }][steps];
    }
    return steps ? { text: 'Wrote it.' } : { tool: ['write_file', { filepath: 'NOTES.md', content: 'ready\n' }] };
  });
  const p = project(t);
  const home = tempDir(t, 'codico-team-home-');
  const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js'), 'agent', '--team', '--auto', '--json', '--no-session',
    '--model', 'ollama/test-model', '--ollama-url', url, 'write the notes'], { cwd: p.cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, '.codico', 'config.json') } });
  child.stdin.end();   // nothing piped in
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const status = await new Promise(resolve => child.on('exit', resolve));
  const events = out.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.filter(e => e.type === 'agent').map(e => [e.name, e.role, e.state, e.files]), [['notes', 'writer', 'done', ['NOTES.md']]]);
  assert.equal(events.find(e => e.type === 'run_result').ok, true, out);
  assert.equal(status, 0);
  assert.equal(p.read('NOTES.md'), 'ready\n');
  assert.deepEqual(fs.readdirSync(path.join(home, '.codico', 'agents')), [], 'nothing left behind');
});

test('a model that fails hands the request to another one, for that request only', async t => {
  const tried = [];
  const failures = [];
  const agent = m.createCodicoAgent({
    cwd: tempDir(t, 'codico-failover-'), model: 'main-model',
    stream: async function* () {
      const model = agent.model;
      tried.push(model);
      if (model === 'main-model') { throw new Error('429 Too Many Requests: rate limit reached'); }
      yield { type: 'content', text: `Answered by ${model}.` };
    },
    onModelFailure: async (model, reason) => { failures.push([model, reason]); return 'other-model'; },
    onEvent: event => { if (event.type === 'model') { failures.push(['event', event.argument, event.text, event.tool]); } },
  });
  assert.equal(await agent.run('hello'), 'Answered by other-model.');
  assert.deepEqual(failures, [['main-model', 'rate-limited'], ['event', 'main-model', 'other-model', 'rate-limited']]);
  assert.equal(agent.model, 'main-model', 'the next request starts with the chosen model again');
  // A failure another model would share is not handed over.
  const plain = m.createCodicoAgent({ cwd: tempDir(t, 'codico-failover-'), model: 'main-model',
    stream: async function* () { throw new Error('The request has an invalid tool schema'); }, onModelFailure: async () => assert.fail('not asked') });
  await assert.rejects(plain.run('hello'), /invalid tool schema/);
  assert.deepEqual(['503 Service Unavailable', 'connect ECONNREFUSED 127.0.0.1:11434', 'Error 402: insufficient credits', '401 invalid api key', 'model "x" not found', 'tool schema invalid']
    .map(m.failoverReason), ['not answering properly', 'unreachable', 'out of credit', 'not allowed in with its key', 'not there', undefined]);
});
