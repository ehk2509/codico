'use strict';
// Language servers in the CLI: found on PATH (never in the project), asked once for each language, and
// asked by the agent where symbols are defined and used; each of its edits comes back with the errors the
// server then sees. A fake server (fixtures/fakeLsp.js) stands in for vtsls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

/**
 * What a test made, undone in the reverse order of its making: its servers end before their folders go
 * (Windows keeps the folder a process runs in). Each step runs even when one before it failed.
 */
const undo = new WeakMap();
const later = (t, step) => {
  if (!undo.has(t)) {
    const steps = [];
    undo.set(t, steps);
    t.after(async () => {
      let failure;
      for (const next of steps.reverse()) { try { await next(); } catch (error) { failure ??= error; } }
      if (failure) { throw failure; }
    });
  }
  undo.get(t).push(step);
};
const tempDir = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  later(t, async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (error) { if (attempt === 19) { throw error; } await new Promise(resolve => setTimeout(resolve, 250)); }
    }
  });
  return dir;
};
/** An environment variable for this test only. */
const withEnv = (t, name, value) => {
  const previous = process.env[name];
  process.env[name] = value;
  later(t, () => { if (previous === undefined) { delete process.env[name]; } else { process.env[name] = previous; } });
};

/** A folder with a program of this name that starts the fake server. */
function installFake(t, name = 'vtsls') {
  const bin = tempDir(t, 'codico-lsp-bin-');
  const fixture = path.join(__dirname, 'fixtures', 'fakeLsp.js');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@"${process.execPath}" "${fixture}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
  }
  return bin;
}

/** A project with two files: b.ts uses what a.ts defines. */
function project(t) {
  const cwd = tempDir(t, 'codico-lsp-');
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'function helper\nlet x = ERROR\n// WARN later\n');
  fs.writeFileSync(path.join(cwd, 'src', 'b.ts'), 'uses helper\nfunction other\n');
  fs.writeFileSync(path.join(cwd, 'tsconfig.json'), '{}');
  return cwd;
}

/** Servers of a project, with the fake one installed; `asked` counts the permits. */
function servers(t, cwd, bin, answer = m.plainLaunch) {
  const asked = [];
  const log = path.join(tempDir(t, 'codico-lsp-log-'), 'log');
  withEnv(t, 'FAKE_LSP_LOG', log);
  const all = new m.LanguageServers(cwd, async (spec, program) => { asked.push([spec.name, program]); return answer; }, { PATH: bin });
  later(t, () => all.killAll());
  return { all, asked, log };
}

test('a server is found on PATH, outside the project: a cloned repository cannot choose the program', t => {
  const cwd = project(t);
  const bin = installFake(t);
  const inside = path.join(cwd, 'node_modules', '.bin');
  fs.mkdirSync(inside, { recursive: true });
  fs.copyFileSync(path.join(bin, fs.readdirSync(bin)[0]), path.join(inside, fs.readdirSync(bin)[0]));
  const found = m.findProgram('vtsls', cwd, { PATH: [inside, 'relative/bin', bin].join(path.delimiter) });
  // The folder as the system names it (Windows: its long name).
  assert.equal(path.dirname(found), fs.realpathSync.native(bin));
  assert.equal(m.findProgram('vtsls', cwd, { PATH: [inside, '.'].join(path.delimiter) }), undefined);
  const programs = m.serverPrograms(cwd, { PATH: bin });
  const typescript = programs.find(item => item.name === 'TypeScript');
  assert.equal(typescript.command, 'vtsls');
  assert.equal(typescript.used, true, 'tsconfig.json shows the project uses TypeScript');
  const python = programs.find(item => item.name === 'Python');
  assert.equal(python.program, undefined);
  assert.equal(python.used, false);
  assert.match(python.install, /pyright/);
});

test('a server starts once a language is needed, asked once, and answers what the agent asks', async t => {
  const cwd = project(t);
  const { all, asked, log } = servers(t, cwd, installFake(t));
  assert.deepEqual(all.languages(), ['TypeScript']);
  assert.equal(all.status().find(item => item.name === 'TypeScript').state, 'idle');
  const server = await all.for('src/a.ts');
  assert.equal(typeof server, 'object', String(server));
  assert.equal(await all.for('src/b.ts'), server, 'the same server for the same language');
  assert.equal(asked.length, 1);
  assert.equal(asked[0][0], 'TypeScript');
  assert.equal(all.status().find(item => item.name === 'TypeScript').state, 'running');
  assert.match(await all.for('main.py'), /^no Python language server is installed \(pyright-langserver, basedpyright-langserver, pylsp\)$/);
  assert.match(await all.for('notes.txt'), /^no language server is known for \.txt files$/);

  const problems = await server.problems('src/a.ts', 5000);
  assert.deepEqual(problems.map(item => [item.severity, item.message]), [[1, 'found ERROR'], [2, 'found WARN']]);
  assert.deepEqual(m.LanguageServer.describe('src/a.ts', problems), ['src/a.ts:2:9 error 1001: found ERROR', 'src/a.ts:3:4 warning: found WARN']);
  // TypeScript's codes as the compiler writes them; others as their server names them.
  const at = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
  assert.deepEqual(m.LanguageServer.describe('a.ts', [{ range: at, severity: 1, source: 'ts', code: 2322, message: 'Type "number" is not\n  assignable.' }, { range: at, severity: 1, source: 'Pyright', code: 'reportAssignmentType', message: 'No.' }]),
    ['a.ts:1:1 error TS2322: Type "number" is not assignable.', 'a.ts:1:1 error reportAssignmentType: No.']);
  // The file as it is now: a change is seen, and an unchanged file is answered without waiting.
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'function helper\nlet x = 1\n');
  assert.deepEqual(await server.problems('src/a.ts', 5000), []);
  const started = Date.now();
  assert.deepEqual(await server.problems('src/a.ts', 5000), []);
  assert.ok(Date.now() - started < 1000, 'no wait for a file the server already answered on');

  assert.deepEqual(await server.definition('src/b.ts', 1, 'helper'), ['src/a.ts:1: function helper']);
  assert.deepEqual(await server.definition('src/b.ts', undefined, 'Config.helper'), ['src/a.ts:1: function helper'], 'a dotted name: its last part');
  assert.deepEqual(await server.references('src/a.ts', 1, 'helper'), ['src/a.ts:1: function helper', 'src/b.ts:1: uses helper']);
  assert.match(await server.hover('src/b.ts', 1, 'helper'), /^function helper\(\): void\nA function of the project\.$/);
  assert.deepEqual(await server.symbols('src/b.ts'), ['function other (line 2)']);
  await assert.rejects(server.definition('src/a.ts', 1, 'missing'), /"missing" is not in src\/a\.ts \(looked on line 1 first\)/);

  // A rename gives every file's new text; nothing is written yet.
  const renamed = await server.rename('src/a.ts', 1, 'helper', 'assist');
  assert.deepEqual([...renamed.keys()].sort(), ['src/a.ts', 'src/b.ts']);
  assert.equal(renamed.get('src/b.ts').after, 'uses assist\nfunction other\n');
  assert.equal(fs.readFileSync(path.join(cwd, 'src', 'b.ts'), 'utf8'), 'uses helper\nfunction other\n');

  // A change can break another file the server knows: those errors are found too.
  await server.problems('src/b.ts', 5000);
  const since = Date.now();
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'function renamed\n');
  assert.deepEqual(await server.problems('src/a.ts', 5000), []);
  await new Promise(resolve => setTimeout(resolve, 300));
  const elsewhere = await server.errorsElsewhere('src/a.ts', since);
  assert.deepEqual([...elsewhere.keys()], ['src/b.ts']);
  assert.equal(elsewhere.get('src/b.ts')[0].message, "Cannot find name 'helper'.");

  await all.stopAll();
  await new Promise(resolve => setTimeout(resolve, 300));
  const said = fs.readFileSync(log, 'utf8').split('\n');
  assert.ok(said.includes('shutdown') && said.includes('exit'), 'stopped as editors stop it');
});

test('a server that gives diagnostics only when asked (TypeScript 7) is asked, for the file and the others it knows', async t => {
  const cwd = project(t);
  withEnv(t, 'FAKE_LSP_PULL', '1');
  const { all, log } = servers(t, cwd, installFake(t));
  const server = await all.for('src/a.ts');
  assert.equal(typeof server, 'object', String(server));
  const started = Date.now();
  assert.deepEqual((await server.problems('src/a.ts', 5000)).map(item => item.message), ['found ERROR', 'found WARN']);
  assert.ok(Date.now() - started < 2000, 'asked, not waited for');
  assert.deepEqual(await server.problems('src/b.ts', 5000), []);
  const since = Date.now();
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'function renamed\n');
  assert.deepEqual(await server.problems('src/a.ts', 5000), []);
  const elsewhere = await server.errorsElsewhere('src/a.ts', since);
  assert.equal(elsewhere.get('src/b.ts')[0].message, "Cannot find name 'helper'.");
  assert.ok(fs.readFileSync(log, 'utf8').split('\n').filter(line => line === 'textDocument/diagnostic').length >= 4);
});

test('a server that sends only what changed: no word on a file it spoke of means no change, and is not waited for long', async t => {
  const cwd = project(t);
  withEnv(t, 'FAKE_LSP_CHANGES', '1');
  const { all } = servers(t, cwd, installFake(t));
  const server = await all.for('src/a.ts');
  assert.deepEqual((await server.problems('src/a.ts', 5000)).map(item => item.message), ['found ERROR', 'found WARN']);
  // A comment more: the same diagnostics, so the server says nothing.
  fs.appendFileSync(path.join(cwd, 'src', 'a.ts'), '// more\n');
  let started = Date.now();
  assert.deepEqual((await server.problems('src/a.ts', 5000)).map(item => item.message), ['found ERROR', 'found WARN']);
  const waited = Date.now() - started;
  assert.ok(waited >= 1000 && waited < 3000, `waited ${waited} ms`);
  // The error fixed: the server says so at once.
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'function helper\n');
  started = Date.now();
  assert.deepEqual(await server.problems('src/a.ts', 5000), []);
  assert.ok(Date.now() - started < 1000);
});

test('a server that was not approved is not asked for again, and the reason is kept', async t => {
  const cwd = project(t);
  const { all, asked } = servers(t, cwd, installFake(t), 'the user did not approve starting the TypeScript language server');
  assert.equal(await all.for('src/a.ts'), 'the user did not approve starting the TypeScript language server');
  assert.equal(await all.for('src/b.ts'), 'the user did not approve starting the TypeScript language server');
  assert.equal(asked.length, 1);
  const state = all.status().find(item => item.name === 'TypeScript');
  assert.equal(state.state, 'unavailable');
  assert.match(state.why, /did not approve/);
});

test('a TypeScript server is used only where it can serve the project: typescript-language-server needs TypeScript 6 or older, tsc --lsp TypeScript 7', t => {
  const cwd = project(t);
  const bin = installFake(t, 'typescript-language-server');
  const typescript = () => m.serverPrograms(cwd, { PATH: bin }).find(item => item.name === 'TypeScript');
  // TypeScript 7 has no tsserver for it to run: doctor says what it needs.
  assert.equal(typescript().program, undefined);
  assert.deepEqual(typescript().unusable, [{ command: 'typescript-language-server', needs: 'TypeScript 6 or older, in the project or installed beside it' }]);
  fs.mkdirSync(path.join(cwd, 'node_modules', 'typescript', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'node_modules', 'typescript', 'lib', 'tsserver.js'), '');
  assert.equal(typescript().command, 'typescript-language-server', 'the project has TypeScript 6');

  // tsc serves editors from TypeScript 7 on: found through npm's link to the package.
  const prefix = tempDir(t, 'codico-lsp-tsc-');
  const tsc = (version) => {
    const pkg = path.join(prefix, version, 'lib', 'node_modules', 'typescript');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'typescript', version }));
    const folder = path.join(prefix, version, 'bin');
    fs.mkdirSync(folder);
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(folder, 'node_modules', 'typescript'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version }));
      fs.writeFileSync(path.join(folder, 'tsc.cmd'), '@exit 1\r\n');
    } else {
      fs.writeFileSync(path.join(pkg, 'bin', 'tsc'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      fs.symlinkSync(path.join(pkg, 'bin', 'tsc'), path.join(folder, 'tsc'));
    }
    return folder;
  };
  const other = project(t);
  const old = m.serverPrograms(other, { PATH: tsc('5.9.3') }).find(item => item.name === 'TypeScript');
  assert.equal(old.program, undefined);
  assert.deepEqual(old.unusable, [{ command: 'tsc', needs: 'TypeScript 7 or newer' }]);
  const native = m.serverPrograms(other, { PATH: tsc('7.1.2') }).find(item => item.name === 'TypeScript');
  assert.equal(native.command, 'tsc');
});

test('a server that does not start gives way to the next one of its language', async t => {
  const cwd = project(t);
  // A vtsls that ends at once, and the fake one as tsgo.
  const broken = tempDir(t, 'codico-lsp-broken-');
  if (process.platform === 'win32') { fs.writeFileSync(path.join(broken, 'vtsls.cmd'), '@exit 3\r\n'); }
  else { fs.writeFileSync(path.join(broken, 'vtsls'), '#!/bin/sh\nexit 3\n', { mode: 0o755 }); }
  const working = installFake(t, 'tsgo');
  const { all, asked } = servers(t, cwd, [broken, working].join(path.delimiter));
  const server = await all.for('src/a.ts');
  assert.equal(typeof server, 'object', String(server));
  assert.equal(server.spec.command, 'tsgo');
  assert.deepEqual(asked.map(([language, program]) => [language, path.basename(program).replace(/\.cmd$/, '')]), [['TypeScript', 'vtsls'], ['TypeScript', 'tsgo']]);
});

test('text edits apply from the last to the first, so the earlier positions stay right', () => {
  const at = (line, character) => ({ line, character });
  assert.equal(m.applyEdits('one two\nthree two\n', [
    { range: { start: at(0, 4), end: at(0, 7) }, newText: 'TWO' },
    { range: { start: at(1, 6), end: at(1, 9) }, newText: '2' },
    { range: { start: at(0, 0), end: at(0, 3) }, newText: '1' },
  ]), '1 TWO\nthree 2\n');
});

/** A model that makes the given tool calls, one a step, then ends; it records what it was sent. */
function scripted(calls) {
  const seen = [];
  let step = 0;
  const stream = async function* (history, tools) {
    seen.push({ history: history.map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)), tools: tools.map(tool => tool.name), lsp: tools.find(tool => tool.name === 'lsp') });
    const call = calls[step++];
    if (call) {
      yield { type: 'native_tool', call: { id: `c${step}`, name: call.name, arguments: call.arguments } };
      yield { type: 'finish', reason: 'tool_calls' };
    } else {
      yield { type: 'content', text: 'Done.' };
      yield { type: 'finish', reason: 'stop' };
    }
  };
  return { seen, stream };
}

test('each edit comes back with the errors the server sees, and the agent can ask it and rename with it', async t => {
  const cwd = project(t);
  const { all } = servers(t, cwd, installFake(t));
  const model = scripted([
    { name: 'edit_file', arguments: { filepath: 'src/a.ts', old_str: 'let x = ERROR', new_str: 'let x = 1' } },
    { name: 'edit_file', arguments: { filepath: 'src/a.ts', old_str: 'let x = 1', new_str: 'let x = ERROR' } },
    { name: 'lsp', arguments: { action: 'references', file: 'src/b.ts', line: 1, symbol: 'helper' } },
    { name: 'lsp', arguments: { action: 'rename', file: 'src/a.ts', line: 1, symbol: 'helper', new_name: 'assist' } },
  ]);
  const events = [];
  const agent = m.createCodicoAgent({ cwd, model: 'm', permissions: 'all', languageServers: all, stream: model.stream, onEvent: event => events.push(event),
    review: async () => ({ approved: true }) });
  await agent.run('fix the error');
  assert.ok(model.seen[0].tools.includes('lsp'));
  assert.match(model.seen[0].lsp.description, /installed here: TypeScript and JavaScript\)/);
  const results = events.filter(event => event.type === 'toolResult');
  assert.match(results[0].text, /\n\[Language server\] No errors in src\/a\.ts\.\n\(and 1 warning: lsp diagnostics lists them\)$/);
  assert.deepEqual(results[0].problems, { errors: 0, warnings: 1 });
  assert.match(results[1].text, /\n\[Language server\] src\/a\.ts has 1 error now:\nsrc\/a\.ts:2:9 error 1001: found ERROR/);
  assert.deepEqual(results[1].problems, { errors: 1, warnings: 1 });
  assert.match(results[2].text, /^2 places with helper:\nsrc\/a\.ts:1: function helper\nsrc\/b\.ts:1: uses helper$/);
  assert.equal(results[2].argument, 'references helper · src/b.ts:1');
  assert.match(results[3].text, /^Rename helper to assist in 2 files: src\/a\.ts, src\/b\.ts$/);
  assert.deepEqual(agent.touchedFiles.filter(file => file.startsWith('src/')).sort(), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(agent.lastVerification?.files?.sort(), ['src/a.ts', 'src/b.ts'], 'the renamed files are changes to verify');
  assert.equal(fs.readFileSync(path.join(cwd, 'src', 'b.ts'), 'utf8'), 'uses assist\nfunction other\n');
  // The model read each result, the errors included.
  assert.ok(model.seen[2].history.some(text => text.includes('src/a.ts has 1 error now')));
  assert.equal(m.summarizeResult('lsp', results[2].text, true).summary, '2 places with helper');
});

test('without a server installed the agent has no lsp tool, and edits say nothing of errors', async t => {
  const cwd = project(t);
  const { all } = servers(t, cwd, tempDir(t, 'codico-lsp-empty-'));
  const model = scripted([{ name: 'edit_file', arguments: { filepath: 'src/a.ts', old_str: 'let x = ERROR', new_str: 'let x = 1' } }]);
  const events = [];
  const agent = m.createCodicoAgent({ cwd, model: 'm', permissions: 'all', languageServers: all, stream: model.stream, onEvent: event => events.push(event), review: async () => ({ approved: true }) });
  await agent.run('fix it');
  assert.ok(!model.seen[0].tools.includes('lsp'));
  const result = events.find(event => event.type === 'toolResult');
  assert.doesNotMatch(result.text, /Language server/);
  assert.equal(result.problems, undefined);
});

test('a server can start in the sandbox, which still lets it read and answer', async t => {
  if (await m.sandboxMissing(false)) { t.skip('no sandbox on this computer'); return; }
  const cwd = project(t);
  // The sandbox has a /tmp of its own: the fake server's folder, made under the real one, is shown to it.
  const bin = installFake(t);
  const box = await m.commandBox({ setting: 'always', network: false, writable: [bin] }, cwd, false);
  assert.ok(box.wrap);
  const { all } = servers(t, cwd, bin, m.confinedLaunch(box.wrap));
  const server = await all.for('src/a.ts');
  assert.equal(typeof server, 'object', String(server));
  const problems = await server.problems('src/a.ts', 8000);
  assert.deepEqual(problems.map(item => item.message), ['found ERROR', 'found WARN']);
});
