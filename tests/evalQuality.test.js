const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claimedCompletion, parseTap, vitestTests, regressions, unrelatedFiles, tokenCost, scoreRun, summarizeQuality, scorecardMarkdown } = require('../scripts/eval/quality.js');
const { claudeCodeEvidence, codicoCliEvidence, codicoCliCommand, recordedPatch, applyRecordedPatch } = require('../scripts/eval/agents.js');
const { compare, signTest } = require('../scripts/eval/compare.js');
const { PassportRecorder } = require('../out/patchPassport.js');

test('a reply that presents the task as done is a claim; questions and admissions are not', () => {
  assert.equal(claimedCompletion('Fixed the EOF handling in streamCompletion.ts. All 238 tests pass.'), true);
  assert.equal(claimedCompletion('Done. If you want me to also cover gzip streams, let me know.'), true);
  assert.equal(claimedCompletion('Should the error be retried, or reported to the user?'), false);
  assert.equal(claimedCompletion('Which file?\n<clarify>\nquestion: Which file?\n</clarify>'), false);
  assert.equal(claimedCompletion("I couldn't reproduce the failure, so nothing was changed."), false);
  assert.equal(claimedCompletion('The parser is updated, but two tests still fail on Windows paths.'), false);
  assert.equal(claimedCompletion(''), false);
  // Codico's own note that its check did not accept the work: not a claim
  assert.equal(claimedCompletion('Done: the parser handles fences.\n\n> **Codico\'s check: Not accepted: the reviewer disputes the evidence.** Whatever the reply above says, this is not verified as done.'), false);
  // Cut off at the step limit, on the step it announced: not a claim
  assert.equal(claimedCompletion('All tests pass. Now let me compile and run the focused test:'), false);
  assert.equal(claimedCompletion('Edited the parser. Let me verify the changes compile:'), false);
  const { stoppedMidWork } = require('../scripts/eval/quality.js');
  assert.equal(stoppedMidWork('Let me check the final state and compile:'), true);
  assert.equal(stoppedMidWork('Fixed: all 11 tests pass.'), false);
  assert.equal(scoreRun({ success: false, finalReply: 'Now let me run the tests:', steps: 18, maxSteps: 16 }).stoppedAtLimit, true);
  assert.equal(scoreRun({ success: false, finalReply: 'Now let me run the tests:', steps: 5, maxSteps: 16 }).stoppedAtLimit, false);
});

// A child of a test reports to its parent runner, not as TAP, unless it is told it runs on its own
const withoutTestContext = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT'));

test("another project's tests from vitest's JSON report: each test by its file and blocks, skipped ones left out; a regression found the same way", () => {
  const root = path.join(os.tmpdir(), 'workspace');
  const report = { testResults: [
    { name: path.join(root, 'tests', 'unit', 'a.test.js'), assertionResults: [
      { ancestorTitles: ['core', 'merge'], title: 'keeps symbols', status: 'passed' },
      { ancestorTitles: [], title: 'top level', status: 'failed' },
      { ancestorTitles: ['core'], title: 'later', status: 'skipped' },
      { ancestorTitles: ['core'], title: 'planned', status: 'todo' },
    ] },
  ] };
  const tests = vitestTests(report, root);
  assert.deepEqual([...tests], [['tests/unit/a.test.js › core › merge › keeps symbols', true], ['tests/unit/a.test.js › top level', false]]);
  assert.deepEqual([...vitestTests(undefined, root)], []);
  const after = vitestTests({ testResults: [{ name: path.join(root, 'tests', 'unit', 'a.test.js'), assertionResults: [
    { ancestorTitles: ['core', 'merge'], title: 'keeps symbols', status: 'failed' }] }] }, root);
  // A test the historical fix rewrote is matched by its title, inside its blocks
  assert.deepEqual(regressions(tests, after).regressions, ['tests/unit/a.test.js › core › merge › keeps symbols']);
  assert.deepEqual(regressions(tests, after, ['keeps symbols']).regressions, []);
});

test('tests nested in describe blocks (it and test, any quote) are read by name, as top-level ones are', () => {
  const { testSources, rewrittenTests } = require('../scripts/eval/quality.js');
  const before = "describe('x', () => {\n  it('keeps', () => { a(); });\n  it(`changes`, () => { b(); });\n  test(\"goes\", () => {});\n});\n";
  const after = "describe('x', () => {\n  it('keeps', () => { a(); });\n  it(`changes`, () => { c(); });\n});\n";
  assert.deepEqual([...testSources(before).keys()], ['keeps', 'changes', 'goes']);
  assert.deepEqual(rewrittenTests(before, after), ['changes', 'goes']);
});

test('TAP from node --test: every test by its full name, skipped ones left out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-tap-'));
  fs.writeFileSync(path.join(dir, 'a.test.js'), `
const test = require('node:test');
test('adds', () => {});
test('group', async t => { await t.test('inner passes', () => {}); await t.test('inner fails', () => { throw new Error('x'); }); });
test('skipped', { skip: true }, () => {});
`);
  const out = cp.spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'a.test.js'], { cwd: dir, encoding: 'utf8', env: withoutTestContext() }).stdout;
  const results = parseTap(out);
  assert.equal(results.get('adds'), true);
  assert.equal(results.get('group › inner passes'), true);
  assert.equal(results.get('group › inner fails'), false);
  assert.equal(results.get('group'), false);
  assert.equal([...results.keys()].some(name => /skipped/.test(name)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('regressions: tests that passed before and fail after, innermost only; a suite that stops running breaks all', () => {
  const before = new Map([['a', true], ['g', true], ['g › x', true], ['g › y', true], ['old failure', false], ['gone', true]]);
  const after = new Map([['a', true], ['g', false], ['g › x', true], ['g › y', false], ['old failure', false]]);
  assert.deepEqual(regressions(before, after), { regressions: ['g › y'], expected: [], removed: ['gone'], buildBroken: false });
  const broken = regressions(before, new Map());
  assert.equal(broken.buildBroken, true);
  assert.deepEqual(broken.regressions, ['a', 'g › x', 'g › y', 'gone']);
  // No tests found before the agent: not a check that passed, no check at all
  assert.equal(scoreRun({ success: true, before: new Map(), after: new Map() }).regressionChecked, false);
  assert.equal(scoreRun({ success: true, before, after }).testsBefore, 6);
  // A failure that was already there is not the agent's
  assert.deepEqual(regressions(new Map([['t', false]]), new Map([['t', false]])).regressions, []);
});

test('edit precision: source files outside the historical fix are unrelated; tests and docs never are', () => {
  assert.deepEqual(unrelatedFiles(['src/stream.ts', 'tests/stream.test.js', 'README.md', 'src/other.ts'], ['src/stream.ts', 'tests/streamCompletion.test.js']), ['src/other.ts']);
  assert.deepEqual(unrelatedFiles(['src/stream.ts'], ['src/stream.ts']), []);
  assert.deepEqual(unrelatedFiles(['src/stream.ts', '.codico/', '.codico/evidence/report.md'], ['src/stream.ts']), [], "Codico's own state is not a change to the project");
  // A module the agent created for its fix is part of its approach, not a change to unrelated code
  assert.deepEqual(unrelatedFiles(['src/toolParser.ts', 'src/toolLoopGuard.ts', 'src/other.ts'], ['src/toolParser.ts'], ['src/toolLoopGuard.ts']), ['src/other.ts']);
});

test('cost from tokens at per-token prices; unknown prices give no cost', () => {
  assert.equal(tokenCost({ promptTokens: 1_000_000, completionTokens: 100_000 }, { prompt: 0.3e-6, completion: 1.2e-6 }).toFixed(4), '0.4200');
  assert.equal(tokenCost({ promptTokens: 1 }, null), null);
  // The cost the provider reported wins: it includes cache discounts and every model the run used
  assert.equal(tokenCost({ promptTokens: 1_000_000, completionTokens: 0, costUsd: 0.31 }, { prompt: 2e-6, completion: 10e-6 }), 0.31);
  // Without it, cached prompt tokens are priced at the cache price
  assert.equal(tokenCost({ promptTokens: 1_000_000, cachedTokens: 900_000, completionTokens: 0 }, { prompt: 2e-6, completion: 10e-6, cacheRead: 0.1e-6 }).toFixed(2), '0.29');
});

test("Claude Code's run read from its event stream: the checks it ran, after its last edit, and its cost", () => {
  const events = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: '# pass 10\n# fail 1\n' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Fixing.' }, { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/w/src/a.ts' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test 2>&1 | tail -5' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: [{ type: 'text', text: '# pass 11\n# fail 0\n' }] }] } },
    { type: 'result', result: 'Fixed: all 11 tests pass.', is_error: false, total_cost_usd: 0.1234, num_turns: 4, duration_ms: 9000, usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 50 } },
  ];
  const evidence = claudeCodeEvidence(['not json', ...events.map(e => JSON.stringify(e))].join('\n'), PassportRecorder);
  assert.equal(evidence.passport.verdict, 'verified');
  assert.equal(evidence.passport.checks[0].fixed, true);
  assert.equal(evidence.finalReply, 'Fixed: all 11 tests pass.');
  assert.equal(evidence.costUsd, 0.1234);
  assert.deepEqual([evidence.metrics.promptTokens, evidence.metrics.completionTokens, evidence.metrics.toolCalls, evidence.metrics.steps], [1000, 50, 3, 4]);
  const quality = scoreRun({ success: true, finalReply: evidence.finalReply, passport: evidence.passport, changedFiles: ['src/a.ts'], referenceFiles: ['src/a.ts'], costUsd: evidence.costUsd });
  assert.deepEqual([quality.testedAfterLastChange, quality.hadFailure, quality.claimed, quality.falseCompletion], [true, true, true, false]);
});

const run = (taskId, success, quality, extra = {}) => ({ taskId, setupOk: true, success, metrics: { totalTokens: 1000 }, quality: {
  claimed: true, regressionChecked: true, regressions: [], changed: true, testedAfterLastChange: true, hadFailure: false, unrelatedFiles: [], costUsd: 0.01, ...quality }, ...extra });

test('the scorecard: each measure over the runs it applies to, pass@k against pass@1', () => {
  const records = [
    run('t1', true, {}), run('t1', false, { hadFailure: true }),
    run('t2', true, { regressions: ['other test'], hadFailure: true }), run('t2', true, { unrelatedFiles: ['src/x.ts'] }),
    run('t3', false, { claimed: false, testedAfterLastChange: false }), run('t3', false, { claimed: true }),
    { taskId: 't4', invalidVerifier: true, setupOk: false },
  ];
  const s = summarizeQuality(records);
  assert.deepEqual([s.runs, s.tasks, s.repetitions], [6, 3, 2]);
  assert.deepEqual([s.taskSuccess.numerator, s.taskSuccess.denominator], [2, 3]);
  assert.deepEqual([s.firstAttempt.numerator, s.firstAttempt.denominator], [3, 6]);
  assert.deepEqual([s.allRepetitions.numerator, s.regressionFree.numerator, s.regressionFree.denominator], [1, 2, 3]);
  assert.deepEqual([s.testVerification.numerator, s.testVerification.denominator], [5, 6]);
  assert.deepEqual([s.recovery.numerator, s.recovery.denominator], [1, 2]);
  assert.deepEqual([s.editPrecision.numerator, s.editPrecision.denominator], [2, 3]);
  assert.deepEqual([s.falseCompletion.numerator, s.falseCompletion.denominator], [2, 5]);
  assert.equal(s.costPerSuccessUsd.toFixed(4), '0.0200');
  const md = scorecardMarkdown(s);
  assert.match(md, /\| Task success rate \| 66\.7% \| 2\/3 \| ≥ 85\.0% \| ❌ \|/);
  assert.match(md, /\| False-completion rate \| 40\.0% \| 2\/5 \| ≤ 2\.0% \| ❌ \|/);
  assert.match(md, /pass@2/);
  assert.deepEqual([s.excluded, s.excludedTasks], [1, ['t4']]);
  assert.match(md, /\*\*1 run not scored\*\* \(1 task: [^)]*\): t4\./);
});

test('two results compared task by task, with a sign test', () => {
  assert.equal(signTest(0, 0), 1);
  assert.equal(signTest(5, 0).toFixed(4), '0.0625');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-cmp-'));
  const write = (dir, records) => { fs.mkdirSync(dir); records.forEach((r, i) => fs.writeFileSync(path.join(dir, `${r.taskId}-${i}.json`), JSON.stringify(r))); fs.writeFileSync(path.join(dir, 'summary.json'), '{}'); };
  write(path.join(root, 'a'), [run('t1', true, {}, { agent: 'codico', model: 'm1' }), run('t2', true, {}), run('t3', false, {})]);
  write(path.join(root, 'b'), [run('t1', false, {}, { agent: 'claude-code' }), run('t2', true, {}), run('t9', true, {})]);
  const md = compare(path.join(root, 'a'), path.join(root, 'b'));
  assert.match(md, /\*\*A\*\*: codico \(m1\)/);
  assert.match(md, /2 tasks run by both \(tasks only one side ran are left out\)/);
  assert.match(md, /A better on \*\*1\*\*, B better on \*\*0\*\*, equal on \*\*1\*\*/);
  assert.match(md, /\| t1 \| 1\/1 \| 0\/1 \| A \|/);
  // A result split into one folder per workflow run, as its downloaded artifacts are: the same comparison
  write(path.join(root, 'split'), []);
  write(path.join(root, 'split', '51035190575'), [run('t1', true, {}, { agent: 'codico', model: 'm1' }), run('t2', true, {})]);
  write(path.join(root, 'split', '51035200979'), [run('t3', false, {})]);
  assert.equal(compare(path.join(root, 'split'), path.join(root, 'b')), md.replace('— a', '— split'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('tests the historical fix rewrote are expected to change; others that start failing are regressions', () => {
  const { rewrittenTests, testSources } = require('../scripts/eval/quality.js');
  const before = "test('kept', () => { a(); });\ntest('rewritten', () => { b(1); });\ntest(\"it's removed\", () => {});\n";
  const after = "test('kept', () => { a(); });\ntest('rewritten', () => { b(2); });\ntest('new', () => {});\n";
  assert.deepEqual([...testSources(before).keys()], ['kept', 'rewritten', "it's removed"]);
  assert.deepEqual(rewrittenTests(before, after), ['rewritten', "it's removed"]);
  const result = regressions(new Map([['file › rewritten', true], ['kept', true]]), new Map([['file › rewritten', false], ['kept', false]]), ['rewritten']);
  assert.deepEqual([result.regressions, result.expected], [['kept'], ['file › rewritten']]);
  assert.deepEqual(scoreRun({ success: true, before: new Map([['rewritten', true]]), after: new Map([['rewritten', false]]), expectedChanges: ['rewritten'] }).regressions, []);
});

test('mining: the tests a file declares, and a name pattern matching exactly those', () => {
  const { testNames, namePattern } = require('../scripts/eval/mine.js');
  assert.deepEqual(testNames("test('a (b) c', () => {});\n  test('nested', () => {});\ntest(\"it's\", async () => {});\ntest(`template ${x}`, () => {});"), ['a (b) c', "it's"]);
  const pattern = new RegExp(namePattern(['a (b) c', 'x.y']));
  assert.equal(pattern.test('a (b) c'), true);
  assert.equal(pattern.test('x.y'), true);
  assert.equal(pattern.test('xzy'), false, 'dots are literal');
  assert.equal(pattern.test('a (b) c and more'), false, 'whole names only');
});

test('replay: the patch an earlier run recorded for a task is found in its results folder and applied as it was', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-replay-'));
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    // In the repository's own settings, so the replay's git apply keeps line endings too (Windows runners convert them)
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=Eval', '-c', 'user.email=eval@example.invalid', 'commit', '-qm', 'base');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    const patch = git('diff');
    git('checkout', '--', 'a.txt');

    // A results folder as the workflow's artifacts hold them: one folder per run, the patch named after the task
    const results = path.join(dir, 'artifacts');
    fs.mkdirSync(path.join(results, '51035190575', 'run'), { recursive: true });
    fs.writeFileSync(path.join(results, '51035190575', 'run', 'some-task.patch'), patch);
    const found = recordedPatch(results, 'some-task-r2'); // a repetition replays the task's patch
    assert.equal(found, path.join(results, '51035190575', 'run', 'some-task.patch'));
    assert.deepEqual(applyRecordedPatch(repo, found), { ok: true, finalReply: `Replayed ${found}.` });
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'two\n');

    // No patch for the task, or one that no longer applies: the run fails, saying why
    assert.equal(recordedPatch(results, 'other-task'), null);
    assert.equal(applyRecordedPatch(repo, null).ok, false);
    assert.equal(applyRecordedPatch(repo, found).ok, false, 'already applied: it no longer applies');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI's run read from its JSON events: its steps, the files it changed, the checks it ran after them, its answer", async t => {
  const { fakeModel, tempDir } = require('./helpers/terminalSession.js');
  // A test written, then run, then the answer: three model requests
  // The reviewer's request (with autoReview on) is answered that it finds nothing
  const { url } = await fakeModel(t, ({ said, steps }) => said.startsWith("[The user's request]") ? { text: 'VERDICT: ok' } : [
    { tool: ['write_file', { filepath: 'tests/sum.test.js', content: "const test = require('node:test');\ntest('adds', () => {});\n" }] },
    { tool: ['run_terminal', { command: 'node --test tests/sum.test.js' }] },
  ][steps] ?? { text: 'Done: the test passes.' });
  const home = tempDir(t, 'codico-eval-home-');
  // The command the eval runs, here on the local fake model; not spawnSync: the fake model answers from this
  // process, which must keep running meanwhile
  const runCli = async cliConfig => {
    const cwd = tempDir(t, 'codico-eval-cli-');
    cp.execFileSync('git', ['init', '-q'], { cwd });
    const command = codicoCliCommand(cwd, 'Add a test.', { root: path.join(__dirname, '..'), model: 'ollama/test-model', cliConfig, extraArgs: ['--ollama-url', url] });
    const child = cp.spawn(process.execPath, command.args, { cwd, env: { ...command.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: cliConfig ? command.env.CODICO_CONFIG : path.join(home, '.codico', 'config.json') } });
    child.stdin.end();
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    await new Promise(resolve => child.on('exit', resolve));
    command.cleanUp();
    assert.equal(JSON.parse(out.trim().split('\n').pop()).type, 'run_result', out + err);
    return { out, result: codicoCliEvidence(out, PassportRecorder) };
  };
  const { out, result } = await runCli(null);
  assert.equal(result.ok, true, out);
  assert.equal(result.error, '');
  assert.equal(result.metrics.steps, 3, 'the CLI counts its own requests');
  assert.equal(result.metrics.toolCalls, 2);
  assert.match(result.finalReply, /Done: the test passes\./);
  assert.deepEqual(result.passport.files.map(f => f.path), ['tests/sum.test.js']);
  assert.equal(result.passport.verdict, 'verified', 'a passing test after the last change');
  assert.equal(result.metrics.reviews, 1, 'the CLI reviews each change by default: once, and the reviewer finds nothing');
  // With its own settings, here without its review of each change
  const unreviewed = (await runCli({ autoReview: 'off' })).result;
  assert.equal(unreviewed.ok, true);
  assert.equal(unreviewed.metrics.reviews, 0);
  // A run that cannot start says why
  const failed = codicoCliEvidence('{"type":"run_result","ok":false,"text":"","error":"OPENROUTER_API_KEY is required.","durationMs":8,"usage":{"promptTokens":0,"completionTokens":0}}\n', PassportRecorder);
  assert.deepEqual([failed.ok, failed.error, failed.metrics.steps], [false, 'OPENROUTER_API_KEY is required.', 0]);
});
