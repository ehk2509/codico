const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const http = require('node:http');
const { tempDir } = require('./helpers/terminalSession.js');
const { LeanEngine, leanKeys, unsavedText } = require('../out/leanEngine.js');
const { Approvals } = require('../out/approvals.js');
const { PassportRecorder } = require('../out/patchPassport.js');
const { TaskUsage } = require('../out/taskUsage.js');

/**
 * A local model server (OpenAI-compatible) that answers from a script, and reports its usage as servers do,
 * total included: `script` gets the last thing the user said and how many tool results followed it.
 */
async function fakeModel(t, script) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', async () => {
      if (request.method === 'GET') { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ models: [{ name: 'test-model' }], data: [{ id: 'test-model' }] })); return; }
      const sent = JSON.parse(body || '{}');
      if (!sent.messages) { response.statusCode = 404; response.end('{}'); return; }
      requests.push(sent);
      const last = sent.messages.map(m => m.role).lastIndexOf('user');
      const content = sent.messages[last].content;
      const said = typeof content === 'string' ? content : content.filter(p => p.type === 'text').map(p => p.text).join('');
      const steps = sent.messages.slice(last).filter(m => m.role === 'tool').length;
      const reply = await script({ said, steps });
      const delta = reply.tool
        ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${steps}`, type: 'function', function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] }
        : { role: 'assistant', content: reply.text };
      response.setHeader('content-type', 'text/event-stream');
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reply.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test('the lean engine runs a request on the CLI agent: shown in the panel, asked on its cards, reviewed, reported and counted', async t => {
  // Nothing of this computer's own Codico settings or instructions
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url, requests } = await fakeModel(t, ({ said, steps }) => {
    if (said.startsWith("[The user's request]")) { return { text: 'VERDICT: ok' }; }
    if (said === 'Say hi.') { return { text: 'Hi.' }; }
    return [
      { tool: ['write_file', { filepath: 'tests/sum.test.js', content: "const test = require('node:test');\ntest('adds', () => {});\n" }] },
      { tool: ['run_terminal', { command: 'node --test tests/sum.test.js' }] },
    ][steps] ?? { text: 'Done: the test passes.' };
  });
  const cwd = tempDir(t, 'codico-lean-');
  cp.execFileSync('git', ['init', '-q'], { cwd });

  // The panel: everything posted, and each card answered yes as a person would
  const posted = [];
  let approvals;
  const post = message => {
    posted.push(message);
    if (message.type === 'writePermissionRequest') { setImmediate(() => approvals.answerWrite(message.permId, { granted: true })); }
    if (message.type === 'terminalPermissionRequest') { setImmediate(() => approvals.answerCommand(message.permId, true)); }
  };
  approvals = new Approvals(post);
  const passport = new PassportRecorder();
  const usage = new TaskUsage(0);
  const counted = { tools: [], prompt: 0, completion: 0, files: 0 };
  const host = {
    post, approvals, passport: () => passport, usage,
    counted: { tool: event => counted.tools.push(event), tokens: (p, c) => { counted.prompt += p; counted.completion += c; }, fileWritten: () => { counted.files++; } },
  };
  const engine = new LeanEngine();
  const request = (text, msgId) => engine.run(host, { conversation: 'thread-1', earlier: [], text, cwd, model: 'ollama/test-model', ollamaUrl: url,
    effort: 'medium', msgId, signal: new AbortController().signal, canAsk: false, commandTimeoutSeconds: 300 });

  const result = await request('Add a test.', 'm1');
  assert.match(result.answer, /Done: the test passes\./);
  assert.equal(result.steps, 3, 'a write, a test run, the answer');
  // The extension's own cards asked for the file and the command
  const write = posted.find(m => m.type === 'writePermissionRequest');
  assert.equal(write.filepath, 'tests/sum.test.js');
  assert.match(write.diff, /test\('adds'/);
  assert.equal(posted.find(m => m.type === 'terminalPermissionRequest').command, 'node --test tests/sum.test.js');
  // The panel showed the tools, the answer, and the review of the change
  assert.deepEqual(posted.filter(m => m.type === 'toolStart').map(m => [m.tool, m.label]), [['write_file', 'tests/sum.test.js'], ['run_terminal', 'node --test tests/sum.test.js']]);
  assert.deepEqual(posted.filter(m => m.type === 'toolResult').map(m => m.success), [true, true]);
  const shown = posted.filter(m => m.type === 'appendContent' && m.id === 'm1').map(m => m.text).join('');
  assert.match(shown, /Done: the test passes\./);
  assert.match(shown, /Review: no problems found\./);
  // The change report: the file, and the passing test after it
  const report = passport.build();
  assert.deepEqual(report.files.map(f => [f.path, f.added]), [['tests/sum.test.js', 2]]);
  assert.equal(report.verdict, 'verified');
  // The evaluation's counters, and the task's usage (the reviewer's request included)
  assert.deepEqual(counted.tools.map(e => e.tool), ['write_file', 'run_terminal']);
  assert.equal(counted.files, 1);
  assert.deepEqual([counted.prompt, counted.completion], [400, 40], 'four requests of 100 and 10 tokens');
  assert.equal(usage.requests, 4, 'three steps and one review');

  // A follow-up in the same thread goes on from the conversation so far
  const again = await request('Say hi.', 'm2');
  assert.equal(again.answer, 'Hi.');
  assert.match(JSON.stringify(requests.at(-1).messages), /Add a test\./);
});

test('the lean engine gives the agent the keys of the extension: OpenRouter, and a direct provider by its variable', () => {
  assert.deepEqual(leanKeys({ model: 'anthropic/claude-haiku-5.5', apiKey: 'or-key', directApiKey: '' }), { OPENROUTER_API_KEY: 'or-key' });
  assert.deepEqual(leanKeys({ model: 'direct:anthropic/claude-haiku-5-5', apiKey: '', directApiKey: 'direct-key' }), { ANTHROPIC_API_KEY: 'direct-key' });
  assert.deepEqual(leanKeys({ model: 'ollama/qwen3:14b', apiKey: '', directApiKey: '' }), {});
});

test("the lean engine's file changes go through the extension's own file tools: their card, undo and report; one that did not happen is a failure", async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (said.startsWith("[The user's request]")) { return { text: 'VERDICT: ok' }; }
    return [
      { tool: ['write_file', { filepath: 'notes.md', content: 'hello\n' }] },
      { tool: ['edit_file', { filepath: 'notes.md', old_str: 'missing', new_str: 'x' }] },
    ][steps] ?? { text: 'Done.' };
  });
  const cwd = tempDir(t, 'codico-lean-files-');
  const posted = [];
  const post = message => posted.push(message);
  const passport = new PassportRecorder();
  // The extension's tools: they write, and report in words of their own; this edit finds nothing to change
  const hosted = [];
  const fileTool = async tool => {
    hosted.push(tool.type);
    if (tool.type === 'write_file') { require('node:fs').writeFileSync(require('node:path').join(cwd, tool.filepath), tool.content); return `[write_file: ${tool.filepath}] Written`; }
    return `[edit_file: ${tool.filepath}] old_str not found`;
  };
  const engine = new LeanEngine();
  const result = await engine.run({ post, approvals: new Approvals(post), passport: () => passport, usage: new TaskUsage(0), fileTool }, {
    conversation: 't', earlier: [], text: 'Write notes.md.', cwd, model: 'ollama/test-model', ollamaUrl: url, effort: 'medium', msgId: 'm',
    signal: new AbortController().signal, canAsk: false, commandTimeoutSeconds: 300 });
  assert.equal(result.answer, 'Done.');
  assert.deepEqual(hosted, ['write_file', 'edit_file']);
  // Their own card, tool cards and change report: none from the engine for these
  assert.deepEqual(posted.filter(m => ['writePermissionRequest', 'toolStart', 'toolResult'].includes(m.type)), []);
  assert.equal(passport.build(), undefined);
  // The edit changed nothing: the agent was told it failed, with the tool's own words
  const told = JSON.stringify(result.history);
  assert.match(told, /Tool error: the file was not changed\. \[edit_file: notes\.md\] old_str not found/);
});

test('an unsaved editor document is found by its real path, a folder reached through a link included', t => {
  const fs = require('node:fs'); const path = require('node:path');
  const real = tempDir(t, 'codico-lean-real-');
  fs.writeFileSync(path.join(real, 'a.txt'), 'disk\n');
  const link = path.join(tempDir(t, 'codico-lean-link-'), 'project');
  fs.symlinkSync(real, link, 'dir');
  const documents = [{ file: path.join(link, 'a.txt'), text: 'unsaved\n' }];
  assert.equal(unsavedText(documents, path.join(real, 'a.txt')), 'unsaved\n');
  assert.equal(unsavedText(documents, path.join(real, 'b.txt')), undefined);
});
