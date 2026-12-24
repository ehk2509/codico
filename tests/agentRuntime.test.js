'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StandaloneAgent, NodeWorkspace, SessionStore } = require('../dist/standalone.js');
const { projectHistoryForModel } = require('../out/contextProjection');
const { CodeIndex } = require('../out/codeSearch');
const { ExplorationController } = require('../out/explorationController');
const { assessCheck } = require('../out/patchPassport');

const signal = new AbortController().signal;
const put = (cwd, file, text) => {
  const name = path.join(cwd, file);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text);
};
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-turn-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  return cwd;
}
const call = (name, args, id) => ({ type: 'native_tool', call: { name, arguments: args, id } });
const read = (file, id) => call('read_file', { filepath: file }, id);
const write = (file, content) => call('write_file', { filepath: file, content });
const check = command => call('run_terminal', { command });
const say = text => ({ type: 'content', text });

function scripted(cwd, steps, config = {}) {
  const events = [], seen = [], offered = [];
  const agent = new StandaloneAgent({
    cwd, model: 'offline', permissions: 'all', approve: async () => true,
    onEvent: e => events.push(e),
    stream: async function* (history, definitions) {
      const row = steps[seen.length];
      seen.push([...history]);
      offered.push((definitions || []).map(definition => definition.name));
      assert.ok(row, 'unexpected extra model request');
      yield* row;
    }, ...config,
  });
  return { agent, events, seen, offered };
}

test('ranked CLI search uses all terms, follows imports, respects scope, and observes same-size edits and removals', async t => {
  const cwd = fixture(t);
  put(cwd, 'src/rates.ts', 'export function computeAnnualRate() { return 7; }');
  put(cwd, 'src/invoice.ts', "import { computeAnnualRate } from './rates';");
  put(cwd, 'src2/no.ts', 'export function computeAnnualRate() {}');
  put(cwd, 'src/.env.local', 'secretAnnualRate');
  put(cwd, 'src/private.pem', 'secretAnnualRate');
  put(cwd, '.codicoignore', 'src/ignored.ts');
  put(cwd, 'src/ignored.ts', 'secretAnnualRate');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(cwd, 'src/ignored.ts'), path.join(cwd, 'src/linked.ts'));
  }
  const ws = new NodeWorkspace(cwd);
  const search = (query, maxResults = 8) => ws.execute({ type: 'search_code', query, path: './src', maxResults }, signal);
  const found = await search('where is compute annual rate', 1);
  assert.match(found, /1\. src\/rates.ts:1-1  defines: computeAnnualRate/);
  assert.match(found, /used by: src\/invoice.ts/);
  assert.doesNotMatch(found, /2\. |src2|secretAnnualRate|private.pem|ignored.ts|linked.ts/);
  assert.match(await search('secret'), /No match/);
  put(cwd, 'src/rates.ts', 'export function computeHourlyFeeX() { return 3; }');
  fs.unlinkSync(path.join(cwd, 'src/invoice.ts'));
  assert.doesNotMatch(await search('computeHourlyFeeX'), /invoice|Annual/);
  assert.match(await search('hourly'), /src\/rates.ts/);
  put(cwd, '.codicoignore', 'src/ignored.ts\nsrc/rates.ts');
  assert.match(await search('hourly'), /No match/);
  put(cwd, 'src/new.ts', 'export function computeHourlyFee() {}');
  assert.match(await search('hourly'), /new.ts/);
});

test('reverse imports are recalculated after edits, removals and newly resolved modules', () => {
  const index = new CodeIndex();
  index.addFile('a.ts', "import { foo } from './b';");
  assert.deepEqual(index.importersOf('b.ts'), []);
  index.addFile('b.ts', 'export function foo() {}');
  assert.deepEqual(index.importersOf('b.ts'), ['a.ts']);
  index.addFile('a.ts', "import { foo } from './c';");
  assert.deepEqual(index.importersOf('b.ts'), []);
  index.addFile('c.ts', 'export function foo() {}');
  assert.deepEqual(index.importersOf('c.ts'), ['a.ts']);
  index.removeFile('a.ts');
  assert.deepEqual(index.importersOf('c.ts'), []);
});

test('large reads expose definition locations and exact numbered edits preserve CRLF and dollar signs', async t => {
  const cwd = fixture(t);
  const source = '// line\r\n'.repeat(310) + 'function convert() {\r\n  return 42;\r\n}\r\n';
  put(cwd, 'file.ts', source);
  const ws = new NodeWorkspace(cwd, 'edits', async () => true);
  assert.match(await ws.execute({ type: 'read_file', filepath: 'file.ts' }, signal), /311 convert/);
  const edited = await ws.execute({ type: 'edit_file', filepath: 'file.ts',
    oldStr: '311\tfunction convert() {\n312\t  return 42;', newStr: '311\tfunction convert() {\n312\t  return "$&";' }, signal);
  assert.match(edited, /Edited file.ts at line 311/);
  assert.equal(fs.readFileSync(path.join(cwd, 'file.ts'), 'utf8'), source.replace('42', () => '"$&"'));
  put(cwd, 'overlap.txt', 'aaa');
  assert.match(await ws.execute({ type: 'edit_file', filepath: 'overlap.txt', oldStr: 'aa', newStr: 'b' }, signal), /exactly once/);
});

test('batched reads run at most four at once, coalesce duplicates, preserve IDs and never cross a write', async t => {
  const cwd = fixture(t);
  const { agent, events } = scripted(cwd, [[...Array.from('abcde', name => read(name, name)),
    read('a', 'again'), write('a.txt', 'new'), read('a', 'after')], [say('finished')] ]);
  let active = 0, peak = 0, reads = 0, version = 0;
  agent.workspace.execute = async tool => {
    if (tool.type === 'write_file') { assert.equal(active, 0); version++; return 'Wrote a.txt (3 bytes)'; }
    reads++; active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, tool.filepath === 'a' ? 8 : 1));
    active--;
    return tool.filepath + version;
  };
  await agent.run('work');
  const results = agent.history.filter(m => m.role === 'tool');
  assert.deepEqual(results.map(r => r.content), ['a0','b0','c0','d0','e0','a0','Wrote a.txt (3 bytes)','a1']);
  assert.deepEqual(results.map(r => r.toolCallId), agent.history[1].nativeToolCalls.map(c => c.id));
  assert.equal(peak, 4);
  assert.equal(reads, 6);
  for (const result of events.filter(e => e.type === 'toolResult')) {
    assert.ok(events.some(e => e.type === 'toolStart' && e.callId === result.callId && e.text === result.argument));
  }
});

test('text batches share read deduplication and approvals stay serialized', async t => {
  const cwd = fixture(t);
  put(cwd, 'a.txt', 'old');
  const tool = (name, body) => ['```' + name, body, '```'].join('\n');
  const readA = tool('read_file', 'filepath: a.txt');
  const { agent, events } = scripted(cwd, [[say([readA, readA, tool('edit_file', 'filepath: a.txt\nold_str:\nold\nnew_str:\nnew'), readA].join('\n'))], [say('done')] ]);
  await agent.run('change');
  assert.deepEqual(events.filter(e => e.type === 'toolStart').map(e => e.tool), ['read_file','edit_file','read_file']);
  assert.match(agent.history[2].content, /old[\s\S]*old[\s\S]*Edited[\s\S]*new/);
});

test('cancellation while awaiting approval prevents the write and later actions, keeping native pairs', async t => {
  const cwd = fixture(t);
  const controller = new AbortController();
  const { agent, events } = scripted(cwd, [[write('a.ts', 'new'), check('npm test')]], {
    approve: async () => { controller.abort(); return true; },
  });
  await assert.rejects(agent.run('work', controller.signal), /stopped/);
  assert.equal(fs.existsSync(path.join(cwd, 'a.ts')), false);
  assert.equal(events.filter(e => e.type === 'toolStart').length, 1);
  assert.equal(agent.history.filter(m => m.role === 'tool').length, 2);
});

test('a repeating model is stopped well before its step budget', async t => {
  const cwd = fixture(t);
  put(cwd, 'x.txt', 'x');
  const { agent, events, seen } = scripted(cwd, Array.from({length: 8}, () => [read('x.txt')]));
  await assert.rejects(agent.run('inspect'), /No tool could run/);
  assert.equal(events.filter(e => e.type === 'toolStart').length, 3);
  assert.equal(seen.length, 6);
});

test('real edit, failing test, premature completion, repair and passing rerun', async t => {
  const cwd = fixture(t);
  put(cwd, 'math.js', 'exports.add = (a,b) => a - b;\n');
  put(cwd, 'math.test.js', "require('node:assert/strict').equal(require('./math').add(2, 3), 5);");
  const run = check('node --test math.test.js');
  const { agent, events, seen } = scripted(cwd, [
    [write('math.js', 'exports.add = (a,b) => a * b;'), run], [say('Everything passed prematurely.')],
    [call('edit_file', { filepath: 'math.js', old_str: 'a * b', new_str: 'a + b' }), run], [say('Fixed.')],
  ]);
  assert.equal(await agent.run('fix addition and test it'), 'Fixed.');
  assert.match(seen[2].at(-1).content, /Verification.*failed/);
  assert.deepEqual(events.filter(e => e.tool === 'run_terminal' && e.type === 'toolResult').map(e => e.ok), [false, true]);
  assert.ok(!events.some(e => e.text?.includes('prematurely')));
  const report = events.find(e => e.type === 'verification').report;
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.files, ['math.js']);
  assert.equal(report.checks[0].kind, 'test');
  assert.match(fs.readFileSync(path.join(cwd, 'math.js'), 'utf8'), /a \+ b/);
});

test('new edits invalidate passes and unanswered verification prompts are bounded', async t => {
  const cwd = fixture(t);
  const { agent, seen, events } = scripted(cwd, [
    [write('a.ts','first'), check('npm test'), write('a.ts','second')], [say('Done!')], [say('No further checks.')],
  ]);
  agent.workspace.execute = async tool => tool.type === 'write_file' ? 'Wrote a.ts (5 bytes)' : 'Exit code: 0\n# pass 5\n# fail 0';
  assert.match(await agent.run('fix'), /No successful project check/);
  assert.equal(seen.length, 3);
  assert.equal(events.find(e => e.type === 'verification').report.status, 'unverified');
});

test('verification does not consume the last request when there is no room to report the result', async t => {
  const { agent, seen } = scripted(fixture(t), [[write('a.ts', 'x')], [say('Edited.')]], { maxSteps: 3 });
  assert.match(await agent.run('fix'), /No successful project check/);
  assert.equal(agent.lastVerification.status, 'unverified');
  assert.equal(seen.length, 2);
});

test('a denied check never prompts again and documentation does not require tests', async t => {
  const cwd = fixture(t);
  const { agent, seen } = scripted(cwd, [[write('a.ts','x'), check('npm test')], [say('Stopped.')]], {approve: async kind => kind === 'write'});
  assert.match(await agent.run('fix'), /approval declined/);
  assert.equal(seen.length, 2);
  const docs = scripted(cwd, [[write('README.md', 'intro')], [say('Done.')]]);
  assert.equal(await docs.agent.run('docs'), 'Done.');
  assert.equal(docs.seen.length, 2);
});

test('an earlier failing check is not erased by an unrelated passing check', async t => {
  const cwd = fixture(t);
  const { agent, events } = scripted(cwd, [[write('x.js', 'x'), check('npm test'), check('npm run build')], [say('Done')], [say('Blocked')]]);
  agent.workspace.execute = async tool => tool.type === 'write_file' ? 'Wrote x.js' : tool.command === 'npm test' ? 'Exit code: 1' : 'Exit code: 0';
  assert.match(await agent.run('fix'), /check failed/);
  assert.equal(events.find(e => e.type === 'verification').report.status, 'failed');
});

test('a successful test in another package does not clear a failed check after a repair', async t => {
  const cwd = fixture(t);
  const { agent, events } = scripted(cwd, [
    [write('a/x.js', 'x'), check('cd a && npm test'), write('a/x.js', 'y'), check('cd b && npm test')],
    [say('Done')], [say('Blocked')],
  ]);
  agent.workspace.execute = async tool => tool.type === 'write_file' ? 'Wrote a/x.js' :
    tool.command.startsWith('cd a') ? 'Exit code: 1' : 'Exit code: 0';
  assert.match(await agent.run('fix'), /previously failing test check/);
  assert.equal(events.find(e => e.type === 'verification').report.status, 'unverified');
});

test('missing diagnostics do not register a failed build or block an alternative check', async t => {
  const cwd = fixture(t);
  const { agent } = scripted(cwd, [
    [write('x.js', 'void 0'), call('get_diagnostics', {}), check('node --test x.js')], [say('Passed')],
  ]);
  await agent.run('fix');
  assert.equal(agent.lastVerification.status, 'passed');
  assert.equal(agent.lastVerification.checks.length, 1);
});

test('long sessions retain the user request and complete pairs for native and text calls', t => {
  const cwd = fixture(t);
  const store = new SessionStore(cwd, path.join(cwd, '.sessions'));
  const session = store.create('offline');
  const prompt = { role: 'user', content: 'Fix the calculations.' };
  for (const native of [true, false]) {
    session.history = [prompt];
    for (let i = 0; i < 155; i++) {
      const id = String(i);
      if (native) {
        session.history.push({ role: 'assistant', content: '', nativeToolCalls: [read('x.js', id).call] },
          { role: 'tool', content: 'result', toolCallId: id });
      } else {
        session.history.push({ role: 'assistant', content: 'read ' + id }, { role: 'user', content: '[Tool Results] ' + id });
      }
    }
    session.history.push({ role: 'assistant', content: 'Done' });
    store.save(session);
    const { history } = store.load(session.id);
    assert.ok(history.length <= 300 && history.length >= 298);
    assert.equal(session.history.length, 312);
    assert.deepEqual(history[0], prompt);
    assert.equal(history.at(-1).content, 'Done');
    for (let i = 1; i < history.length - 1; i += 2) {
      assert.equal(history[i].role, 'assistant');
      if (native) { assert.equal(history[i].nativeToolCalls[0].id, history[i+1].toolCallId); }
      else { assert.equal(history[i+1].content, '[Tool Results] ' + history[i].content.slice(5)); }
    }
  }
});

test('editor and terminal check assessment reject hidden failures, empty tests and failed teardown', () => {
  assert.equal(assessCheck('npm run build || true','build',0,'').outcome, 'unknown');
  assert.equal(assessCheck('npm test','test',1,'# pass 5\n# fail 0').outcome, 'failed');
  assert.equal(assessCheck('npm test','test',null,'# pass 5\n# fail 0').outcome, 'failed');
  assert.equal(assessCheck('node --test','test',0,'ℹ pass 0\r\nℹ fail 0').outcome, 'unknown');
  const control = new ExplorationController('fix');
  control.beginIteration();
  control.after({ type: 'edit_file', filepath: 'x.js' }, 'Edit applied successfully');
  control.after({ type: 'run_terminal', command: 'npm test | tail' }, '[run_terminal]\nExit: 0\n# pass 4\n# fail 2');
  assert.equal(control.verificationPending, true);
});

test('a large recent batch fits its tool allowance without breaking IDs, request text, or canonical history', () => {
  const request = { role: 'user', content: 'Preserve this entire request.' };
  const history = [request, { role: 'assistant', content: '', nativeToolCalls: [] }];
  for (let i=0; i<5; i++) {
    history[1].nativeToolCalls.push({ name: 'read_file', id: String(i), arguments: { filepath: i + '.ts' } });
    history.push({ role: 'tool', content: i + 'a'.repeat(12000) + 'end', toolName: 'read_file', toolCallId: String(i) });
  }
  const copy = JSON.stringify(history);
  const projected = projectHistoryForModel(history, { maxToolChars: 6000 });
  assert.equal(projected.history[0].content, request.content);
  assert.ok(projected.history.slice(2).reduce((sum,m) => sum + m.content.length, 0) <= 6000);
  assert.deepEqual(projected.history.slice(2).map(m => m.toolCallId), ['0','1','2','3','4']);
  assert.ok(projected.history.slice(2).every(m => m.content.endsWith('end') && m.content.includes('omitted')));
  assert.equal(JSON.stringify(history), copy);
});

test('search suggests tests of callers and naming matches without asserting coverage', () => {
  const index = new CodeIndex();
  index.addFile('src/rate.ts', 'export const rate = 3');
  index.addFile('src/price.ts', "import { rate } from './rate';");
  index.addFile('tests/checkout.test.ts', "import '../src/price';");
  index.addFile('spec/rate.spec.ts', '// black-box test');
  assert.deepEqual(index.relatedTests('src/rate.ts'), ['tests/checkout.test.ts', 'spec/rate.spec.ts']);
  index.removeFile('src/price.ts');
  assert.deepEqual(index.relatedTests('src/rate.ts'), ['spec/rate.spec.ts']);
});

test('plan updates are visible but a self-reported completed checklist never counts as a check', async t => {
  const cwd = fixture(t);
  const items = [{ status: 'done', text: 'Run all tests' }];
  const { agent, events } = scripted(cwd, [[write('a.js', 'a'), call('update_todo', { items })], [say('Edited.')]], { permissions: 'edits' });
  assert.match(await agent.run('edit'), /No successful project check/);
  assert.deepEqual(events.find(e => e.items).items, items);
  assert.equal(agent.lastVerification.status, 'unverified');
});

test('batched exact search retains the last partial batch, glob filters and symbol literals', async t => {
  const cwd = fixture(t);
  for (let i=0; i<17; i++) { put(cwd, 'dir/file' + i + '.js', 'function $rate() {}\nfunction $rateAbove() {}'); }
  put(cwd, 'other.ts', 'function $rate() {}');
  const ws = new NodeWorkspace(cwd);
  const matches = await ws.execute({ type: 'search_files', glob: 'dir/*.js', pattern: '$rate()', isRegex: false }, signal);
  assert.equal(matches.split('\n').length, 17);
  const symbols = await ws.execute({ type: 'lsp_symbol', query: '$rate' }, signal);
  assert.equal(symbols.split('\n').length, 18);
  assert.doesNotMatch(symbols, /rateAbove/);
});

test('clipped logs keep a middle failure and the runner summary', () => {
  const { clipTerminalOutput } = require('../out/terminalProcess');
  const output = 'start\n' + 'OK\n'.repeat(5000) + 'FAIL math.test.js\nExpected 2 but received 1\n' + 'OK\n'.repeat(5000) + '# fail 1';
  const visible = clipTerminalOutput(output, 4000);
  assert.match(visible, /^start[\s\S]*FAIL math.test.js\nExpected 2[\s\S]*# fail 1$/);
  assert.ok(visible.length < 4100);
});

test('packaged CLI across a local streaming provider reports failed checks to automation', async t => {
  const cwd = fixture(t);
  const http = require('node:http');
  const { execFile } = require('node:child_process');
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/api/tags') { res.end('{"models":[{"name":"offline"}]}'); return; }
      if (req.url === '/api/ps') { res.end('{"models":[{"name":"offline","context_length":32768}]}'); return; }
      if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
      requests.push(JSON.parse(body));
      const tools = [write('math.test.js', "throw Error('offline test failure')"), check('node --test math.test.js')];
      const delta = requests.length === 1 ? { tool_calls: tools.map(({call}, index) => ({
        index, id: 'tool' + index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })) } : {content: 'Could not repair the failing test.'};
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const { error, stdout, stderr } = await new Promise(resolve => {
    const child = execFile(process.execPath, [path.resolve(__dirname, '../packages/cli/bin/codico.js'), 'agent',
      'create and run test', '--allow-commands', '--yes', '--json', '--no-session', '--max-steps', '4',
      '--model', 'ollama/offline', '--ollama-url', endpoint], {cwd, timeout: 20000, env: {...process.env, HOME: cwd, USERPROFILE: cwd}},
      (error, stdout, stderr) => resolve({error, stdout, stderr}));
    child.stdin.end();
  });
  assert.equal(error?.code, 1, stderr + stdout);
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.find(e => e.type === 'verification')?.report.status, 'failed', stdout + stderr);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1].messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['tool0', 'tool1']);
  assert.match(requests[2].messages.at(-1).content, /Verification/);
});

test('each model request starts with the previous one, so the provider can serve it from its cache', async t => {
  const cwd = fixture(t);
  put(cwd, 'big.js', Array.from({ length: 400 }, (_, i) => `const value${i} = ${i};`).join('\n'));
  const { agent, seen } = scripted(cwd, [
    [read('big.js', 'r1')],
    [say('Checking the folder.'), call('list_directory', { dirpath: '.' }, 'l1')],
    [read('big.js', 'r2')],
    [say('Done.')],
  ]);
  await agent.run('inspect big.js', signal);
  assert.equal(seen.length, 4);
  for (let i = 1; i < seen.length; i++) {
    assert.deepEqual(seen[i].slice(0, seen[i - 1].length), seen[i - 1], `request ${i + 1} extends request ${i}`);
  }
  const reads = seen[3].filter(m => m.role === 'tool' && m.toolName === 'read_file');
  assert.ok(reads[0].content.includes('value0 = 0'), 'the first read is sent as it was read');
  assert.match(reads[1].content, /^\[Same result as an earlier read_file call/, 'the unchanged re-read points to it');
});

test('a reply cut off at the output limit is continued, and none of its tool calls run', async t => {
  const cwd = fixture(t);
  const cut = { type: 'finish', reason: 'max_tokens' };
  const { agent, seen, events } = scripted(cwd, [
    [say('Writing it.'), write('half.js', 'module.exports = {'), cut],
    [write('whole.js', 'module.exports = 1;'), say('')],
    [say('Done.')],
  ], { permissions: 'edits' }); // no commands: the turn ends without a verification step
  assert.match(await agent.run('write the module', signal), /^Done\./);
  assert.equal(fs.existsSync(path.join(cwd, 'half.js')), false, 'the cut reply\'s write did not run');
  assert.equal(fs.readFileSync(path.join(cwd, 'whole.js'), 'utf8'), 'module.exports = 1;');
  const note = seen[1].at(-1);
  assert.equal(note.role, 'user');
  assert.match(note.content, /cut off at the output limit, so none of its tool calls ran/);
  assert.equal(seen[1].at(-2).content, 'Writing it.', 'what was said is kept');
  assert.ok(events.some(e => e.type === 'thinking' && e.text === 'Continuing'));
});

test('three cut-off replies in a row stop the turn with a plain explanation', async t => {
  const cwd = fixture(t);
  const cut = [say('…'), { type: 'finish', reason: 'length' }];
  const { agent } = scripted(cwd, [cut, cut, cut]);
  await assert.rejects(agent.run('write a novel', signal), /output limit three times in a row/);
});

test('a reply the provider stopped with an error is not taken as the answer', async t => {
  const cwd = fixture(t);
  const { agent } = scripted(cwd, [[say('Half an answ'), { type: 'finish', reason: 'error' }]]);
  await assert.rejects(agent.run('explain the parser', signal), /The provider stopped the reply with an error\. The task may be incomplete: try again\./);
});

test('a declined request says so, with its category', async t => {
  const cwd = fixture(t);
  const { agent } = scripted(cwd, [[{ type: 'finish', reason: 'refusal', detail: 'cyber' }]]);
  await assert.rejects(agent.run('do something', signal), /The model declined this request \(cyber\)\. Rephrase it, or choose another model with \/model\./);
});

test('a tool call whose arguments are not valid JSON is sent back to the model to send again, not the request stopped', async t => {
  const cwd = fixture(t);
  put(cwd, 'notes.md', 'hello\n');
  const malformed = { type: 'stream_error', message: 'OpenRouter returned malformed native tool arguments for: read_file (received: "{\\"filepath\\": \\"notes.md\\", end_line\\">8}")' };
  const { agent, seen } = scripted(cwd, [
    [malformed],
    [read('notes.md', 'r1')],
    [say('It says hello.')],
  ]);
  assert.equal(await agent.run('What does notes.md say?'), 'It says hello.');
  // The model was told what was wrong, with what it sent
  assert.match(JSON.stringify(seen[1]), /did not run: its arguments were not valid JSON/);
  assert.match(JSON.stringify(seen[1]), /end_line/);

  // Twice in one request is told; a third time stops it, as before
  const { agent: again } = scripted(cwd, [[malformed], [malformed], [malformed]]);
  await assert.rejects(again.run('What does notes.md say?'), /malformed native tool arguments/);
});

test('file changes can be made by the host (an editor with its own undo): the agent still sees them; a read-only agent never asks it', async t => {
  const cwd = fixture(t);
  const hosted = [];
  // The host writes the file its own way (here in capitals, to tell it from the workspace's write)
  const hostTools = { names: ['write_file', 'edit_file'], run: async tool => {
    hosted.push(tool.type);
    fs.writeFileSync(path.join(cwd, tool.filepath), tool.content.toUpperCase());
    return `[write_file: ${tool.filepath}] Written by the editor`;
  } };
  const { agent, events } = scripted(cwd, [
    [call('write_file', { filepath: 'notes.md', content: 'hello\n' }, 'w1')],
    [say('Written.')],
  ], { hostTools });
  assert.equal(await agent.run('Write notes.md.'), 'Written.');
  assert.deepEqual(hosted, ['write_file']);
  assert.equal(fs.readFileSync(path.join(cwd, 'notes.md'), 'utf8'), 'HELLO\n');
  const result = events.find(e => e.type === 'toolResult' && e.tool === 'write_file');
  assert.equal(result.ok, true);
  assert.match(result.text, /Written by the editor/);
  assert.equal(result.diff.added, 1, 'the agent sees the change the host made (so its review of the change runs)');

  // A read-only agent: its workspace refuses, the host is not asked
  const reader = scripted(cwd, [[call('write_file', { filepath: 'other.md', content: 'x\n' }, 'w2')], [say('Refused.')]], { hostTools, permissions: 'read' });
  await reader.agent.run('Write other.md.');
  assert.deepEqual(hosted, ['write_file']);
  assert.equal(fs.existsSync(path.join(cwd, 'other.md')), false);
});

test("tools only the host has (its browser, debugger, web search) are offered and run by it, as the agent's tier allows; its commands are the agent's checks", async t => {
  const cwd = fixture(t);
  const hosted = [];
  const names = ['run_terminal', 'web_search', 'browser_navigate', 'debug'];
  const run = async tool => { hosted.push(tool.type); return tool.type === 'run_terminal' ? (tool.command === 'npm test' ? 'Exit code: 0\n1 passing' : 'Exit code: 1\n1 failing') : `[${tool.type}] from the editor`; };
  const { agent, events, offered } = scripted(cwd, [
    [call('web_search', { query: 'node test runner' }, 's1'), call('browser_navigate', { url: 'http://localhost:3000' }, 'b1')],
    [check('npm test'), check('npm run lint')],
    [say('Looked.')],
  ], { hostTools: { names, run } });
  assert.equal(await agent.run('Look it up.'), 'Looked.');
  for (const name of names) { assert.ok(offered[0].includes(name), `${name} is offered`); }
  assert.deepEqual(hosted, ['web_search', 'browser_navigate', 'run_terminal', 'run_terminal']);
  assert.match(events.find(e => e.type === 'toolResult' && e.tool === 'web_search').text, /from the editor/);
  // A command the host ran passes or fails by the exit code it reports, as the agent's own would
  assert.deepEqual(events.filter(e => e.type === 'toolResult' && e.tool === 'run_terminal').map(e => e.ok), [true, false]);

  // A read-only agent: the host's tools that only look, not its commands, its browser's clicks or its debugger
  const reader = scripted(cwd, [[call('debug', { action: 'start' }, 'd1')], [say('Ok.')]], { hostTools: { names, run }, permissions: 'read' });
  await reader.agent.run('Debug it.');
  assert.ok(reader.offered[0].includes('web_search'));
  assert.deepEqual(names.filter(name => reader.offered[0].includes(name)), ['web_search']);
  assert.equal(hosted.length, 4, 'a tool the tier does not allow is not run');
});

test("calls written in Claude's own form run, and what the reply wrote after its last call is neither shown nor kept", async t => {
  const cwd = fixture(t);
  put(cwd, 'notes.md', 'HELLO-FROM-NOTES\n');
  // Through the Claude Code provider the model has no native tools: it writes its calls, then goes on as if it had their results
  const { agent, events, seen } = scripted(cwd, [
    [say('Looking first.\n<invoke name="read_file">\n<parameter name="filepath">notes.md</parameter>\n</invoke>\n'), say('The workspace looks empty: the file returned nothing.')],
    [say('It says HELLO-FROM-NOTES.')],
  ]);
  assert.equal(await agent.run('What does notes.md say?'), 'It says HELLO-FROM-NOTES.');
  // The call ran, and its result reached the model
  assert.ok(events.some(e => e.type === 'toolStart' && e.tool === 'read_file'));
  assert.match(JSON.stringify(seen[1]), /HELLO-FROM-NOTES/);
  // What it wrote after the call, without its result, was not shown, and is not in the conversation
  const shown = events.filter(e => e.type === 'delta').map(e => e.text).join('');
  assert.match(shown, /Looking first\./);
  assert.doesNotMatch(shown, /looks empty/);
  assert.doesNotMatch(JSON.stringify(seen[1]), /looks empty/);
});

test("calls written in other models' forms run as well, and none of their text is shown while it streams", async t => {
  const forms = {
    'Mistral': '[TOOL_CALLS]read_file[ARGS]{"filepath": "notes.md"}',
    'gpt-oss': '<|start|>assistant<|channel|>commentary to=functions.read_file <|constrain|>json<|message|>{"filepath":"notes.md"}<|call|>',
    'Gemma': '```tool_code\nprint(default_api.read_file(filepath="notes.md"))\n```',
    'Llama (JSON)': '{"name": "read_file", "parameters": {"filepath": "notes.md"}}',
    'DeepSeek': '<｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{"filepath": "notes.md"}<｜tool▁call▁end｜>',
  };
  for (const [family, call] of Object.entries(forms)) {
    const cwd = fixture(t);
    put(cwd, 'notes.md', 'HELLO-FROM-NOTES\n');
    // Streamed five characters at a time, and followed by what the model made up before any result
    const chunks = `Reading the notes.\n${call}\nThey are empty.`.match(/[\s\S]{1,5}/g).map(say);
    const { agent, events, seen } = scripted(cwd, [chunks, [say('It says HELLO-FROM-NOTES.')]]);
    assert.equal(await agent.run('What does notes.md say?'), 'It says HELLO-FROM-NOTES.', family);
    assert.match(JSON.stringify(seen[1]), /HELLO-FROM-NOTES/, family);
    assert.doesNotMatch(JSON.stringify(seen[1]), /They are empty/, family);
    const beforeTool = events.slice(0, events.findIndex(e => e.type === 'toolStart'));
    assert.equal(beforeTool.filter(e => e.type === 'delta').map(e => e.text).join('').trim(), 'Reading the notes.', family);
  }
});

test('a reply that writes the same call over and over is read no further: its stream is stopped, the call runs once, and the model is told', async t => {
  const cwd = fixture(t);
  put(cwd, 'README.md', '# Demo\n');
  // As Claude Opus wrote it through the Claude Code provider (2026-12-24): the same call 299 times in one reply
  const call = (name, param, value) => say(`<invoke name="${name}">\n<parameter name="${param}">${value}</parameter>\n</invoke>\n`);
  let yielded = 0;
  const reply = [say('Looking at the project.\n'), call('list_directory', 'dirpath', '.'), call('find_files', 'pattern', '*.md'),
    ...Array.from({ length: 300 }, () => call('list_directory', 'dirpath', '.'))];
  const seen = [];
  const events = [];
  const agent = new StandaloneAgent({ cwd, model: 'offline', permissions: 'all', approve: async () => true, onEvent: e => events.push(e),
    stream: async function* (history) {
      seen.push([...history]);
      if (seen.length === 1) { for (const chunk of reply) { yielded++; yield chunk; } return; }
      yield say('The project has a README.');
    } });
  assert.equal(await agent.run('Plan new features.'), 'The project has a README.');
  // The calls ran once each; the stream was stopped at the first call written again
  assert.deepEqual(events.filter(e => e.type === 'toolStart').map(e => `${e.tool} ${e.text}`), ['list_directory .', 'find_files *.md']);
  assert.ok(yielded < 10, `the reply was read no further (${yielded} pieces read)`);
  const results = JSON.stringify(seen[1].at(-1));
  assert.match(results, /README\.md/);
  assert.match(results, /wrote the same tool call again and again before its result came back/);
  // The reply up to the third time the call was written: the listing ran once, its second writing shares its result
  assert.equal((JSON.stringify(seen[1]).match(/<invoke/g) || []).length, 3);
});

test('a reply may write at most 25 calls in its text: the rest are not run, and the model is told', async t => {
  const cwd = fixture(t);
  for (let i = 1; i <= 30; i++) { put(cwd, `n${i}.md`, `note ${i}\n`); }
  const calls = Array.from({ length: 30 }, (_, i) => say(`<invoke name="read_file">\n<parameter name="filepath">n${i + 1}.md</parameter>\n</invoke>\n`));
  const { agent, events, seen } = scripted(cwd, [calls, [say('Read them.')]]);
  assert.equal(await agent.run('Read the notes.'), 'Read them.');
  assert.equal(events.filter(e => e.type === 'toolStart').length, 25);
  assert.match(JSON.stringify(seen[1].at(-1)), /more than 25 tool calls/);
});

test('a file left unsaved in an editor is read as the editor has it, not the stale disk copy', async t => {
  const cwd = fixture(t);
  put(cwd, 'dirty.txt', 'one\ntwo\n');
  const workspace = new NodeWorkspace(cwd, 'read');
  const signal = new AbortController().signal;
  workspace.unsaved = file => file === fs.realpathSync(path.join(cwd, 'dirty.txt')) ? 'one\nTWO-UNSAVED\n' : undefined;
  assert.match(await workspace.execute({ type: 'read_file', filepath: 'dirty.txt' }, signal), /TWO-UNSAVED/);
  workspace.unsaved = undefined;
  const disk = await workspace.execute({ type: 'read_file', filepath: 'dirty.txt' }, signal);
  assert.match(disk, /two/);
  assert.doesNotMatch(disk, /UNSAVED/);
});
