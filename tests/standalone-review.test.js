'use strict';
// The review of a request's change: a reviewer reads it whole, what it finds goes back to the agent to fix,
// and a last review says what is left. A scripted model plays both the agent and the reviewer.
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

/**
 * The agent's steps (a tool call, or text to end), and the reviewer's answers in turn. It records what the
 * reviewer was shown.
 */
function scripted(steps, reviews) {
  const shown = [];
  let step = 0;
  let review = 0;
  const stream = async function* (history) {
    const first = typeof history[0]?.content === 'string' ? history[0].content : '';
    if (first.startsWith("[The user's request]")) {
      shown.push(first);
      const answer = reviews[review++];
      if (answer instanceof Error) { yield { type: 'stream_error', message: answer.message }; return; }
      yield { type: 'content', text: answer };
      yield { type: 'usage', promptTokens: 300, completionTokens: 20, totalTokens: 320 };
      yield { type: 'finish', reason: 'stop' };
      return;
    }
    const next = steps[step++] ?? { text: 'Nothing more.' };
    if (next.text !== undefined) {
      yield { type: 'content', text: next.text };
      yield { type: 'finish', reason: 'stop' };
      return;
    }
    yield { type: 'native_tool', call: { id: `c${step}`, name: next.name, arguments: next.arguments } };
    yield { type: 'finish', reason: 'tool_calls' };
  };
  return { stream, shown };
}

function agentFor(t, model, autoReview = { model: 'reviewer-model' }) {
  const cwd = tempDir(t, 'codico-review-');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src', 'sum.js'), 'export function sum(list) {\n  let total = 0;\n  for (const n of list) { total += n; }\n  return total;\n}\n');
  fs.writeFileSync(path.join(cwd, 'README.md'), '# Sum\n');
  const events = [];
  const agent = m.createCodicoAgent({ cwd, model: 'm', permissions: 'edits', stream: model.stream, onEvent: event => events.push(event), review: async () => ({ approved: true }), autoReview: autoReview || undefined });
  return { cwd, agent, reviews: () => events.filter(event => event.type === 'review') };
}

const breakIt = { name: 'edit_file', arguments: { filepath: 'src/sum.js', old_str: '  return total;', new_str: '  return total - 1;' } };
const fixIt = { name: 'edit_file', arguments: { filepath: 'src/sum.js', old_str: '  return total - 1;', new_str: '  return total;' } };

test("the reviewer's answer: its problems, none, or nothing clear", () => {
  assert.deepEqual(m.reviewFindings('VERDICT: ok'), []);
  assert.deepEqual(m.reviewFindings('VERDICT: problems\n- src/a.js: `x - 1` drops the last item, so totals are wrong\n- src/b.js: the caller still passes two arguments'),
    ['src/a.js: `x - 1` drops the last item, so totals are wrong', 'src/b.js: the caller still passes two arguments']);
  assert.deepEqual(m.reviewFindings('VERDICT: problems\n1. src/a.js: wrong\n2) src/b.js: also wrong'), ['src/a.js: wrong', 'src/b.js: also wrong']);
  assert.equal(m.reviewFindings('It looks good to me.'), undefined);
  assert.equal(m.reviewFindings(Array.from({ length: 12 }, (_, i) => `- p${i}: x`).join('\n')).length, 8, 'at most 8');
});

test('what the reviewer finds goes back to the agent, which fixes it; the last review finds nothing', async t => {
  const faster = { name: 'edit_file', arguments: { filepath: 'src/sum.js', old_str: '  let total = 0;\n  for (const n of list) { total += n; }\n  return total;', new_str: '  return list.reduce((total, n) => total + n, 1);' } };
  const fix = { name: 'edit_file', arguments: { filepath: 'src/sum.js', old_str: 'total + n, 1);', new_str: 'total + n, 0);' } };
  const model = scripted([faster, { text: 'Done.' }, fix, { text: 'Fixed: the sum starts at 0.' }],
    ['VERDICT: problems\n- src/sum.js: `reduce(..., 1)` starts at 1, so every sum is one too big', 'VERDICT: ok']);
  const { cwd, agent, reviews } = agentFor(t, model);
  const answer = await agent.run('make sum faster');
  const unchecked = '\n\nNo successful project check was observed after the last code edit.';
  assert.equal(answer, 'Fixed: the sum starts at 0.' + unchecked);
  assert.match(fs.readFileSync(path.join(cwd, 'src', 'sum.js'), 'utf8'), /reduce\(\(total, n\) => total \+ n, 0\)/);
  assert.deepEqual(reviews().map(event => [event.argument, event.findings.length, event.final]), [['reviewer-model', 1, false], ['reviewer-model', 0, true]]);
  // The reviewer saw the request, the answer, the checks and the change; the agent read what it found.
  assert.match(model.shown[0], /^\[The user's request\]\nmake sum faster\n\n\[The agent's answer\]\nDone\.\n\n\[Checks\]\n.+\n\n\[The change\]\n--- src\/sum\.js\n/);
  assert.match(model.shown[0], /\n-  let total = 0;[\s\S]*\n\+  return list\.reduce\(\(total, n\) => total \+ n, 1\);/);
  assert.ok(agent.history.some(message => typeof message.content === 'string' && message.content.startsWith('[Review] A reviewer read your whole change and found a problem:\n- src/sum.js: `reduce(..., 1)`')));
  // The second review saw the whole change from the start, as it is now.
  assert.match(model.shown[1], /\n\+  return list\.reduce\(\(total, n\) => total \+ n, 0\);/);
  assert.doesNotMatch(model.shown[1], /n, 1\)/);
  assert.equal(agent.spent.tokens, 640, 'the reviews count in the request');
});

test('what a last review still finds ends the answer', async t => {
  const model = scripted([breakIt, { text: 'Done.' }, { name: 'edit_file', arguments: { filepath: 'src/sum.js', old_str: '  return total - 1;', new_str: '  return total - 2;' } }, { text: 'Changed it.' }],
    ['VERDICT: problems\n- src/sum.js: one too small', 'VERDICT: problems\n- src/sum.js: now two too small']);
  const { agent, reviews } = agentFor(t, model);
  const answer = await agent.run('make sum faster');
  assert.equal(answer, 'Changed it.\n\nNo successful project check was observed after the last code edit.\n\nA review of the change still finds:\n- src/sum.js: now two too small');
  assert.deepEqual(reviews().map(event => event.final), [false, true]);
});

test('no review without a change to code, nor again when nothing changed since the last', async t => {
  // Only reading: nothing to review.
  const reading = scripted([{ name: 'read_file', arguments: { filepath: 'src/sum.js' } }, { text: 'It adds the numbers.' }], []);
  const first = agentFor(t, reading);
  assert.equal(await first.agent.run('what does sum do?'), 'It adds the numbers.');
  assert.equal(reading.shown.length, 0);
  // Documentation only: not reviewed.
  const docs = scripted([{ name: 'edit_file', arguments: { filepath: 'README.md', old_str: '# Sum', new_str: '# Sum of numbers' } }, { text: 'Retitled.' }], []);
  const second = agentFor(t, docs);
  assert.equal(await second.agent.run('retitle the readme'), 'Retitled.');
  assert.equal(docs.shown.length, 0);
  // The agent disagrees and changes nothing: the same change is not reviewed again.
  const disputed = scripted([breakIt, { text: 'Done.' }, { text: 'Subtracting one is what the request asked for.' }], ['VERDICT: problems\n- src/sum.js: one too small']);
  const third = agentFor(t, disputed);
  assert.match(await third.agent.run('make sum one less'), /^Subtracting one is what the request asked for\./);
  assert.equal(disputed.shown.length, 1);
  // Without autoReview there is none.
  const off = scripted([breakIt, { text: 'Done.' }], []);
  const fourth = agentFor(t, off, false);
  assert.match(await fourth.agent.run('make sum faster'), /^Done\./);
  assert.equal(off.shown.length, 0);
});

test('a review that fails or gives no clear answer is said, and the request still ends', async t => {
  const failing = scripted([breakIt, { text: 'Done.' }], [new Error('the reviewer model is unreachable')]);
  const first = agentFor(t, failing);
  assert.match(await first.agent.run('make sum faster'), /^Done\./);
  assert.deepEqual(first.reviews().map(event => [event.ok, event.text]), [[false, 'The review could not be done: the reviewer model is unreachable']]);
  const unclear = scripted([breakIt, { text: 'Done.' }], ['Seems fine overall.']);
  const second = agentFor(t, unclear);
  assert.match(await second.agent.run('make sum faster'), /^Done\./);
  assert.deepEqual(second.reviews().map(event => [event.ok, event.text]), [[false, 'The review gave no clear answer']]);
});
