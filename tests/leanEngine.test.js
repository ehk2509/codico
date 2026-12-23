const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const http = require('node:http');
const { tempDir } = require('./helpers/terminalSession.js');
const { LeanEngine, cliCommandResult, hostedTools, leanKeys, runLeanTurn, threadConversation, unsavedText } = require('../out/leanEngine.js');
const { buildEvaluationRunMetrics } = require('../out/evaluationMetrics.js');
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

test("the lean engine's file changes and commands go through the extension's own tools: their cards, undo, terminal and report; a change that did not happen is a failure", async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (said.startsWith("[The user's request]")) { return { text: 'VERDICT: ok' }; }
    return [
      { tool: ['write_file', { filepath: 'notes.md', content: 'hello\n' }] },
      { tool: ['edit_file', { filepath: 'notes.md', old_str: 'missing', new_str: 'x' }] },
      { tool: ['update_todo', { items: [{ status: 'done', text: 'Write notes.md' }, { status: 'active', text: 'Test it' }] }] },
      { tool: ['run_terminal', { command: 'node --test' }] },
    ][steps] ?? { text: 'Done.' };
  });
  const cwd = tempDir(t, 'codico-lean-files-');
  const posted = [];
  const post = message => posted.push(message);
  const passport = new PassportRecorder();
  // The extension's tools: they write, and report in words of their own; this edit finds nothing to change; the terminal says Exit
  const hosted = [];
  const run = async tool => {
    hosted.push(tool.type);
    if (tool.type === 'write_file') { require('node:fs').writeFileSync(require('node:path').join(cwd, tool.filepath), tool.content); return `[write_file: ${tool.filepath}] Written`; }
    if (tool.type === 'run_terminal') { return `[run_terminal: ${tool.command}]\nExit: 0\nok 1 - notes\n`; }
    return `[edit_file: ${tool.filepath}] old_str not found`;
  };
  const engine = new LeanEngine();
  const tools = { names: hostedTools({ webSearch: false, mcp: false }), run };
  const result = await engine.run({ post, approvals: new Approvals(post), passport: () => passport, usage: new TaskUsage(0), tools }, {
    conversation: 't', earlier: [], text: 'Write notes.md.', cwd, model: 'ollama/test-model', ollamaUrl: url, effort: 'medium', msgId: 'm',
    signal: new AbortController().signal, canAsk: false, commandTimeoutSeconds: 300 });
  assert.equal(result.answer, 'Done.');
  assert.deepEqual(hosted, ['write_file', 'edit_file', 'run_terminal']);
  // Their own cards and change report: none from the engine for these; the task list is the panel's
  assert.deepEqual(posted.filter(m => ['writePermissionRequest', 'terminalPermissionRequest', 'toolStart', 'toolResult'].includes(m.type)), []);
  assert.deepEqual(posted.filter(m => m.type === 'todoUpdate').map(m => m.items), [[{ status: 'done', text: 'Write notes.md' }, { status: 'active', text: 'Test it' }]]);
  assert.equal(passport.build(), undefined);
  // The edit changed nothing: the agent was told it failed, with the tool's own words; the command reads as the agent's own
  const told = JSON.stringify(result.history);
  assert.match(told, /Tool error: the file was not changed\. \[edit_file: notes\.md\] old_str not found/);
  assert.match(told, /Exit code: 0\\nok 1 - notes/);
});

test("the extension's command results read as the CLI agent's own: the exit code first, or why the command did not run or finish", () => {
  const command = 'npm test -- --grep "a b"';
  const head = `[run_terminal: ${command}]`;
  // The wording of workspaceTools.ts runTerminal
  assert.equal(cliCommandResult(command, `${head}\nExit: 0\n1 passing\n(background processes started by this command are still running)`), 'Exit code: 0\n1 passing\n(background processes started by this command are still running)');
  assert.equal(cliCommandResult(command, `${head}\nExit: 2\n`), 'Exit code: 2\n');
  assert.equal(cliCommandResult(command, `${head}\nExit: null`), 'Exit code: null\n');
  assert.equal(cliCommandResult(command, `${head}\n(timed out after 300s — the command and its child processes were killed.)\npartial`), 'Exit code: null (timed out)\n(timed out after 300s — the command and its child processes were killed.)\npartial');
  assert.equal(cliCommandResult(command, `${head} Stopped by user.\npartial`), 'Exit code: null (stopped)\npartial');
  assert.equal(cliCommandResult(command, `${head} ERROR: spawn ENOENT`), 'Tool error: spawn ENOENT');
  assert.equal(cliCommandResult(command, `[run_terminal] Denied by user:\n${command}`), 'Denied: user did not approve command');
  assert.equal(cliCommandResult(command, `${head} The command sandbox is required, and none is available here.`), 'Denied: The command sandbox is required, and none is available here.');
  // A command of several lines; a project hook's refusal, worded alike in both
  assert.equal(cliCommandResult('npm ci\nnpm test', '[run_terminal: npm ci\nnpm test]\nExit: 1\nfailed'), 'Exit code: 1\nfailed');
  assert.equal(cliCommandResult(command, "[run_terminal] Refused by the project's hook: no tests on Fridays"), "[run_terminal] Refused by the project's hook: no tests on Fridays");
});

test('the extension runs the tools it has and the agent lacks, web search and MCP when there are any', () => {
  const tools = hostedTools({ webSearch: false, mcp: false });
  for (const name of ['write_file', 'edit_file', 'run_terminal', 'remember', 'fetch_url', 'app', 'browser_navigate', 'browser_expect', 'debug']) { assert.ok(tools.includes(name), name); }
  // The agent's own: what its loop was measured with
  for (const name of ['read_file', 'search_files', 'search_code', 'update_todo', 'delegate', 'web_search', 'mcp_call']) { assert.ok(!tools.includes(name), name); }
  assert.ok(hostedTools({ webSearch: true, mcp: true }).includes('web_search'));
  assert.ok(hostedTools({ webSearch: true, mcp: true }).includes('mcp_call'));
});

/**
 * The panel's provider as runLeanTurn sees it: its thread, its cards (everything allowed), its counters. `ask` adds a
 * request to the thread, with its turn id, and runs it as the provider does.
 */
function panel(url, cwd) {
  const posted = [];
  const post = message => posted.push(message);
  const approvals = new Approvals(post);
  approvals.allowAllWrites = true; approvals.allowAllCommands = true;
  const turn = { post, approvals, history: [], steer: '', thinkingEffort: 'medium', evaluationMode: true, lastInlineResult: undefined,
    evalToolCalls: 0, evalTrace: [], evalPromptTokens: 0, evalCompletionTokens: 0, evalSteps: 0, dispatchTool: async () => {} };
  let n = 0;
  const ask = (engine, text, options = {}) => {
    const turnId = `u${++n}`;
    turn.history.push({ role: 'user', content: text, turnId });
    return runLeanTurn(engine, turn, { cwd, thread: 'thread', userContent: text, turnId, msgId: `m${n}`, model: 'ollama/test-model', apiKey: '', directApiKey: '',
      ollamaBaseUrl: url, taskUsage: new TaskUsage(0), passport: new PassportRecorder(), fileWritten: () => {}, hostedTools: [], commandTimeoutSeconds: 300,
      maxSteps: 0, signal: new AbortController().signal, ...options });
  };
  return { turn, posted, ask };
}

test("a thread is taken up as its requests and the replies that ended them: the classic loop's steps, notes and tool calls are left out", () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } };
  assert.deepEqual(threadConversation([
    { role: 'user', content: 'Fix the bug.', turnId: 't1' },
    { role: 'assistant', content: 'Looking.', nativeToolCalls: [{ id: 'c1', name: 'read_file', arguments: { filepath: 'a.js' } }] },
    { role: 'tool', content: '1\tx', toolCallId: 'c1', toolName: 'read_file' },
    { role: 'user', content: '[System Verification] You changed code: run a check.' },
    { role: 'assistant', content: 'Fixed: a.js returns 2.', reasoning: 'r' },
    // Stopped before any reply: the next request joins it
    { role: 'user', content: [{ type: 'text', text: 'And this?' }, image], turnId: 't2' },
    { role: 'user', content: 'Go on.', turnId: 't3' },
    { role: 'assistant', content: '```read_file\nfilepath: b.js\n```' },
    { role: 'user', content: '[Tool Results]\n1\ty' },
    { role: 'assistant', content: 'Done.' },
  ]), [
    { role: 'user', content: 'Fix the bug.' },
    { role: 'assistant', content: 'Fixed: a.js returns 2.' },
    { role: 'user', content: [{ type: 'text', text: 'And this?' }, image, { type: 'text', text: 'Go on.' }] },
    { role: 'assistant', content: 'Done.' },
  ]);
  // A thread from before turns had ids: the user's own messages, not the loop's notes; nothing before the first request
  assert.deepEqual(threadConversation([{ role: 'assistant', content: 'Welcome.' }, { role: 'user', content: 'Hi.' }, { role: 'user', content: '[Tool Results]\nx' }, { role: 'assistant', content: 'Hello.' }]),
    [{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Hello.' }]);
});

test("a thread changed since its agent's last request (rewound, a turn on the classic loop) is taken up as it is now; otherwise the agent goes on", async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url, requests } = await fakeModel(t, ({ said, steps }) => {
    if (said === 'Read a.txt.' && steps === 0) { return { tool: ['read_file', { filepath: 'a.txt' }] }; }
    return { text: said === 'Read a.txt.' ? 'It says A.' : 'Ok.' };
  });
  const cwd = tempDir(t, 'codico-lean-thread-');
  require('node:fs').writeFileSync(require('node:path').join(cwd, 'a.txt'), 'A\n');
  const engine = new LeanEngine();
  const { turn, ask } = panel(url, cwd);
  const sent = () => requests.at(-1).messages;

  await ask(engine, 'Read a.txt.');
  assert.equal(turn.history.at(-1).content, 'It says A.');
  await ask(engine, 'And then?');
  assert.ok(sent().some(m => m.role === 'tool'), 'as its agent left it: the agent goes on, its tool calls included');

  // Rewound to the first answer: the agent starts again from the thread as it is now
  turn.history.splice(2);
  await ask(engine, 'Once more?');
  assert.ok(!sent().some(m => m.role === 'tool'), 'started again from the thread');
  assert.ok(!JSON.stringify(sent()).includes('And then?'), 'the request rewound away is gone');
  assert.ok(JSON.stringify(sent()).includes('It says A.'));

  // A turn on the classic loop meanwhile (a plan), with its native tool calls: its request and reply, no tool call without its result
  turn.history.push({ role: 'user', content: 'Plan it.', turnId: 'c1' }, { role: 'assistant', content: '', nativeToolCalls: [{ id: 'x1', name: 'read_file', arguments: { filepath: 'a.txt' } }] },
    { role: 'tool', content: 'A', toolCallId: 'x1', toolName: 'read_file' }, { role: 'assistant', content: 'The plan: one step.' });
  await ask(engine, 'Do it.');
  assert.ok(JSON.stringify(sent()).includes('The plan: one step.'));
  assert.ok(!sent().some(m => m.role === 'assistant' && (m.tool_calls || []).length), 'no tool call without its result');
});

test('a message the user sends while the agent works joins the request at its next step, and the panel is told it went', async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url, requests } = await fakeModel(t, ({ steps }) => steps === 0 ? { tool: ['read_file', { filepath: 'a.txt' }] } : { text: 'A means yes.' });
  const cwd = tempDir(t, 'codico-lean-steer-');
  require('node:fs').writeFileSync(require('node:path').join(cwd, 'a.txt'), 'A\n');
  const { turn, posted, ask } = panel(url, cwd);
  // Typed while the first step runs
  turn.steer = 'Also say what it means.';
  await ask(new LeanEngine(), 'Read a.txt.');
  assert.equal(requests.length, 2);
  assert.ok(!JSON.stringify(requests[0].messages).includes('Also say what it means.'));
  assert.ok(JSON.stringify(requests[1].messages).includes('Also say what it means.'), 'the model read it at the next step');
  assert.equal(turn.steer, '', 'taken once');
  assert.equal(posted.filter(m => m.type === 'queuedDelivered').length, 1);
  assert.ok(posted.some(m => m.type === 'appendContent' && m.text.includes('Also say what it means.')), 'the reply shows where it was taken in');
});

test('past the token budget the agent stops between steps until the user says to go on; Stop ends the request there', async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url, requests } = await fakeModel(t, ({ steps }) => steps < 5 ? { tool: ['read_file', { filepath: 'a.txt' }] } : { text: 'Done.' });
  const cwd = tempDir(t, 'codico-lean-budget-');
  require('node:fs').writeFileSync(require('node:path').join(cwd, 'a.txt'), 'A\n');
  // The user goes on once, then stops
  const posted = [];
  let approvals;
  const post = message => {
    posted.push(message);
    if (message.type === 'checkpoint') { setImmediate(() => approvals.answerCheckpoint(posted.filter(m => m.type === 'checkpoint').length < 2)); }
  };
  approvals = new Approvals(post);
  const result = await new LeanEngine().run({ post, approvals, passport: () => new PassportRecorder(), usage: new TaskUsage(150) }, {
    conversation: 't', earlier: [], text: 'Read a.txt five times.', cwd, model: 'ollama/test-model', ollamaUrl: url, effort: 'medium', msgId: 'm',
    signal: new AbortController().signal, canAsk: false, commandTimeoutSeconds: 300 });
  // 110 tokens a request: under the budget after one, asked after two (go on: the next pause is at 300), and after three (stop)
  const asked = posted.filter(m => m.type === 'checkpoint');
  assert.equal(asked.length, 2);
  assert.match(asked[0].reason, /used 220 tokens, over your 150-token budget/);
  assert.equal(requests.length, 3, 'nothing is sent after Stop');
  assert.equal(result.answer, 'Stopped here, as you asked. The task may be incomplete.');
});

test("each review of the change is counted for the evaluation", async t => {
  process.env.HOME = process.env.USERPROFILE = tempDir(t, 'codico-lean-home-');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (said.startsWith("[The user's request]")) { return { text: 'VERDICT: ok' }; }
    // A change of code (a change of documentation only is not reviewed)
    return said === 'Write sum.js.' && steps === 0 ? { tool: ['write_file', { filepath: 'sum.js', content: 'module.exports = (a, b) => a + b;\n' }] } : { text: 'Written.' };
  });
  const { turn, ask } = panel(url, tempDir(t, 'codico-lean-review-'));
  await ask(new LeanEngine(), 'Write sum.js.');
  assert.deepEqual(turn.evalTrace.filter(e => e.tool === 'review').map(e => e.target), ['0 problems']);
  const metrics = buildEvaluationRunMetrics({ startedAt: 0, steps: turn.evalSteps, toolCalls: turn.evalToolCalls, filesWritten: 1, promptTokens: 0, completionTokens: 0,
    historyMessages: 0, budgetExceeded: false, projectedCharsOmitted: 0, trace: turn.evalTrace }, 0);
  assert.equal(metrics.reviews, 1);
  assert.equal(metrics.toolCalls, 1, 'a review is not a tool call');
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
