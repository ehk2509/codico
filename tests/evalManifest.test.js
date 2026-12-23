const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const suite = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks.json'), 'utf8'));
const v7 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v7.json'), 'utf8'));
const v6 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v6.json'), 'utf8'));
const v5 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v5.json'), 'utf8'));
const v4 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v4.json'), 'utf8'));
const v3 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v3.json'), 'utf8'));
const v2 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v2.json'), 'utf8'));
const v1 = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-v1.json'), 'utf8'));

test('coding holdout v8 is frozen, non-trivial, and internally consistent', () => {
  assert.equal(suite.suiteVersion, 'codico-coding-holdout-v8');
  assert.equal(suite.frozen, true);
  assert.ok(Array.isArray(suite.tasks));
  assert.ok(suite.tasks.length >= 30);
  assert.equal(suite.maxTotalTokens, 0);
  assert.equal(suite.maxTaskMinutes, 0);

  const ids = new Set();
  for (const task of suite.tasks) {
    assert.match(task.id, /^[a-z0-9][a-z0-9-]+$/);
    assert.equal(ids.has(task.id), false, `duplicate task id: ${task.id}`);
    ids.add(task.id);
    assert.match(task.baseCommit, /^[0-9a-f]{40}$/);
    assert.ok(task.prompt.length >= 80);
    // No step limit since v7: a run ends when the agent stops
    assert.equal(task.maxIterations, 0);
    assert.match(task.verifierCommit, /^[0-9a-f]{40}$/);

    if (task.verifierPath) {
      const verifierPath = path.join(root, task.verifierPath);
      assert.equal(fs.existsSync(verifierPath), true);
      // The tests its pattern names are in the file: each name of a pattern ^(?:a|b)$, or a test a plain pattern matches
      const names = [...fs.readFileSync(verifierPath, 'utf8').matchAll(/^test\((['"`])(.*?)\1/gm)].map(match => match[2]);
      const alternation = /^\^\(\?:(.+)\)\$$/.exec(task.testNamePattern);
      const wanted = alternation ? alternation[1].split('|').map(name => new RegExp(`^(?:${name})$`)) : [new RegExp(task.testNamePattern)];
      for (const name of wanted) { assert.ok(names.some(test => name.test(test)), `${task.id}: ${task.verifierPath} has no test matching ${name}`); }
    } else {
      assert.match(task.verifierFile, /\.test\.js$/);
    }
    // Mined tasks: the verifier is the historical fix's own test (or a corrected copy of it), run only for the tests the fix made pass
    if (task.fixCommit) {
      assert.equal(task.verifierCommit, task.fixCommit);
      assert.match(task.testNamePattern, /^\^\(\?:.+\)\$$/);
    }

    assert.equal(task.prompt.toLowerCase().includes(task.testNamePattern.toLowerCase()), false);
  }
});

test('burned v1-v7 suites remain archived', () => {
  assert.equal(v1.suiteVersion, 'codico-coding-holdout-v1');
  assert.equal(v2.suiteVersion, 'codico-coding-holdout-v2');
  assert.equal(v3.suiteVersion, 'codico-coding-holdout-v3');
  assert.equal(v4.suiteVersion, 'codico-coding-holdout-v4');
  assert.equal(v5.suiteVersion, 'codico-coding-holdout-v5');
  assert.equal(v5.maxTotalTokens, 400000);
  assert.equal(v5.maxTaskMinutes, 15);
  assert.equal(v6.suiteVersion, 'codico-coding-holdout-v6');
  for (const archived of [v1, v2, v3, v4, v5, v6]) {
    assert.equal(archived.frozen, true);
    assert.equal(archived.tasks.length, v6.tasks.length);
  }
  assert.equal(v7.suiteVersion, 'codico-coding-holdout-v7');
  assert.equal(v7.frozen, true);
  assert.equal(v7.tasks.length, suite.tasks.length);
});

test('v8 retains integrated resume-overlap scoring from v5', () => {
  const task = suite.tasks.find(t => t.id === 'stream-resume-overlap');
  // v8's copy reads the code with the TypeScript parser (v7's pattern missed functions with type parameters);
  // v7 keeps its copy, which also follows internal helpers and generator functions; v6 keeps the original
  assert.equal(task.verifierPath, 'eval/verifiers/streamResumeOverlapIntegrated.v8.verifier.js');
  assert.equal(v7.tasks.find(t => t.id === 'stream-resume-overlap').verifierPath, 'eval/verifiers/streamResumeOverlapIntegrated.v7.verifier.js');
  assert.equal(v6.tasks.find(t => t.id === 'stream-resume-overlap').verifierPath, 'eval/verifiers/streamResumeOverlapIntegrated.verifier.js');
  const source = fs.readFileSync(path.join(root, task.verifierPath), 'utf8');
  assert.match(source, /integratedRecoveryCall/);
  assert.match(source, /used directly or through an exported streamCompletion recovery helper/);
});

test('v8 retains behavior-level fingerprint and EOF verifiers', () => {
  assert.equal(
    suite.tasks.find(t => t.id === 'stream-unexpected-eof').verifierPath,
    'eval/verifiers/streamUnexpectedEof.verifier.js',
  );
  assert.equal(
    suite.tasks.find(t => t.id === 'tools-fingerprint-arguments').verifierPath,
    'eval/verifiers/toolFingerprintArguments.verifier.js',
  );
});

test('holdout covers multiple historical failure families', () => {
  const categories = new Set(suite.tasks.map(task => task.category));
  // v6's native-history tasks could never be scored (their verifiers load modules the fix created): v7 has none
  for (const required of ['streaming', 'agent-loop', 'tool-parser', 'terminal', 'native-tools', 'security', 'context', 'providers', 'chat-panel']) {
    assert.equal(categories.has(required), true, `missing category: ${required}`);
  }
});

test('v7 kept exactly the v6 tasks that could be scored, unchanged but for the step limit and the interface its prompt names', () => {
  const carried = ['stream-unexpected-eof', 'stream-resume-overlap', 'agent-unfulfilled-action', 'tools-unclosed-fence', 'tools-fingerprint-arguments',
    'tools-write-nested-fences', 'tools-four-backtick-envelope', 'tools-edit-nested-fences', 'tools-stream-closing-line'];
  for (const id of carried) {
    // Unchanged but for the step limit, which v7 removes, and a prompt that may name the function the verifier imports
    const now = v7.tasks.find(t => t.id === id);
    const then = v6.tasks.find(t => t.id === id);
    assert.ok(now.prompt.startsWith(then.prompt), id);
    assert.deepEqual({ ...now, maxIterations: 16, prompt: then.prompt, ...(then.verifierPath ? { verifierPath: then.verifierPath } : {}) }, then, id);
  }
  assert.equal(v7.tasks.filter(t => v6.tasks.some(o => o.id === t.id)).length, carried.length);
});

test('v8 is v7 with five tasks corrected, and nothing else changed', () => {
  // Hidden tests that rejected solutions meeting the request as written: a corrected copy each
  const corrected = {
    'native-clarify-invalid-calls': 'eval/verifiers/nativeClarifyInvalidCalls.v8.verifier.js',
    'tools-stream-closing-line': 'eval/verifiers/toolsStreamClosingLine.v8.verifier.js',
    'markdown-collapsible-code': 'eval/verifiers/markdownCollapsibleCode.v8.verifier.js',
    'stream-resume-overlap': 'eval/verifiers/streamResumeOverlapIntegrated.v8.verifier.js',
  };
  // A request that allowed two different behaviours: it now says which one its test checks
  const clarified = { 'edit-result-snippet': ['between them.', "between them, where A–B are the file's line numbers of the lines left out."] };
  assert.deepEqual(suite.tasks.map(t => t.id), v7.tasks.map(t => t.id));
  for (const task of suite.tasks) {
    const then = v7.tasks.find(t => t.id === task.id);
    const { verifierPath, prompt, ...rest } = task;
    const { verifierPath: verifierBefore, prompt: promptBefore, ...restBefore } = then;
    assert.deepEqual(rest, restBefore, task.id);
    assert.equal(verifierPath, corrected[task.id] ?? verifierBefore, task.id);
    assert.equal(prompt, clarified[task.id] ? promptBefore.replace(...clarified[task.id]) : promptBefore, task.id);
    if (corrected[task.id]) {
      // Each copy says what it corrects
      assert.match(fs.readFileSync(path.join(root, verifierPath), 'utf8'), /^\/\/ v8 copy of /);
    }
  }
  assert.notEqual(suite.tasks.find(t => t.id === 'edit-result-snippet').prompt, v7.tasks.find(t => t.id === 'edit-result-snippet').prompt);
});

test('no task can only be passed by guessing a name: what a verifier imports exists at the base or is named in the prompt', (t) => {
  const { unguessableNames } = require('../scripts/eval/suiteCheck.js');
  // Needs the history of the base and verifier commits, which a shallow checkout (CI) does not have
  const found = suite.tasks.map(task => [task.id, unguessableNames(task)]);
  if (found.some(([, names]) => names === null)) { t.skip('repository history not available'); return; }
  for (const [id, names] of found) {
    assert.deepEqual(names, [], id);
  }
});

test("the suite of axios issues: each task an issue with its request, its base and fix commits, and its hidden tests in axios's unit tests", () => {
  const suite = JSON.parse(fs.readFileSync(path.join(root, 'eval', 'tasks-axios.json'), 'utf8'));
  assert.equal(suite.repository.url, 'https://github.com/axios/axios.git');
  assert.deepEqual(suite.repository.tests, { runner: 'vitest', project: 'unit' });
  // Its install runs no script of the project's packages
  assert.ok(suite.repository.install.includes('--ignore-scripts') && suite.repository.installFallback.includes('--ignore-scripts'));
  assert.equal(suite.tasks.length, 30);
  assert.equal(new Set(suite.tasks.map(task => task.id)).size, 30);
  assert.equal(new Set(suite.tasks.map(task => task.pullRequest)).size, 30);
  for (const task of suite.tasks) {
    assert.match(task.id, /^axios-[a-z0-9-]+$/, task.id);
    // A run's raw agent output is <id>-agent.json: an id ending in -agent would make its record look like one
    assert.doesNotMatch(task.id, /-agent$/, task.id);
    assert.match(task.baseCommit, /^[0-9a-f]{40}$/, task.id);
    assert.match(task.fixCommit, /^[0-9a-f]{40}$/, task.id);
    assert.match(task.verifierFile, /^tests\/unit\/.+\.test\.js$/, task.id);
    assert.ok(task.testNamePattern && task.prompt.length > 150 && !/TODO/.test(task.prompt), task.id);
    assert.ok(Number.isInteger(task.issue) && Number.isInteger(task.pullRequest), task.id);
  }
});
