const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { NodeWorkspace } = require('../dist/standalone.js');

const signal = new AbortController().signal;
const put = (cwd, file, text) => {
  const name = path.join(cwd, file);
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, text);
};
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-search-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  return cwd;
}
let installed = false;
try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); installed = true; } catch { /* not installed */ }

// Every behaviour below holds with ripgrep and with the portable search it falls back to
for (const backend of ['ripgrep', 'portable']) {
  const run = (name, body) => test(`search (${backend}): ${name}`, { skip: backend === 'ripgrep' && !installed && 'ripgrep is not installed' }, async t => {
    const before = process.env.CODICO_NO_RIPGREP;
    if (backend === 'portable') { process.env.CODICO_NO_RIPGREP = '1'; } else { delete process.env.CODICO_NO_RIPGREP; }
    try { await body(t); } finally {
      if (before === undefined) { delete process.env.CODICO_NO_RIPGREP; } else { process.env.CODICO_NO_RIPGREP = before; }
    }
  });

  run('a glob without a folder covers every folder, and braces pick alternatives', async t => {
    const cwd = fixture(t);
    put(cwd, 'src/deep/a.ts', 'export const marker = 1;');
    put(cwd, 'src/b.js', 'const marker = 2;');
    put(cwd, 'notes.md', 'marker');
    const w = new NodeWorkspace(cwd);
    const ts = await w.execute({ type: 'search_files', pattern: 'marker', isRegex: false, glob: '*.ts' }, signal);
    assert.equal(ts, 'src/deep/a.ts:1: export const marker = 1;');
    const code = await w.execute({ type: 'search_files', pattern: 'marker', isRegex: false, glob: '*.{ts,js}' }, signal);
    assert.deepEqual(code.split('\n').map(line => line.split(':')[0]).sort(), ['src/b.js', 'src/deep/a.ts']);
    const files = await w.execute({ type: 'find_files', pattern: '*.{ts,js}' }, signal);
    assert.deepEqual(files.split('\n').sort(), ['src/b.js', 'src/deep/a.ts']);
  });

  run('secrets, ignored files and skipped folders never appear', async t => {
    const cwd = fixture(t);
    put(cwd, 'app.js', 'token-42');
    put(cwd, '.env', 'token-42');
    put(cwd, '.env.local', 'token-42');
    put(cwd, 'config/.npmrc', 'token-42');
    put(cwd, 'node_modules/pkg/index.js', 'token-42');
    put(cwd, 'private/notes.txt', 'token-42');
    put(cwd, '.codicoignore', 'private/\n');
    const w = new NodeWorkspace(cwd);
    assert.equal(await w.execute({ type: 'search_files', pattern: 'token-42', isRegex: false }, signal), 'app.js:1: token-42');
    assert.equal(await w.execute({ type: 'find_files', pattern: '*' }, signal), '.codicoignore\napp.js');
  });

  run('a regular expression ripgrep cannot take (a lookahead) still works', async t => {
    const cwd = fixture(t);
    put(cwd, 'a.js', 'fooBar\nfooBaz\n');
    const w = new NodeWorkspace(cwd);
    assert.equal(await w.execute({ type: 'search_files', pattern: 'foo(?!Bar)', isRegex: true }, signal), 'a.js:2: fooBaz');
  });
}

test('search (ripgrep): files listed in .gitignore are left out, as in the editor\'s search', { skip: !installed && 'ripgrep is not installed' }, async t => {
  const cwd = fixture(t);
  execFileSync('git', ['init', '-q'], { cwd });
  put(cwd, '.gitignore', 'build/\n');
  put(cwd, 'build/out.js', 'needle');
  put(cwd, 'src/in.js', 'needle');
  delete process.env.CODICO_NO_RIPGREP;
  const w = new NodeWorkspace(cwd);
  assert.equal(await w.execute({ type: 'search_files', pattern: 'needle', isRegex: false }, signal), 'src/in.js:1: needle');
});

test('an rg program inside the project is never run, even when its folder is on PATH', { skip: process.platform === 'win32' && 'POSIX shell script' }, async t => {
  const cwd = fixture(t);
  const marker = path.join(fixture(t), 'ran');
  put(cwd, 'tools/rg', `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
  fs.chmodSync(path.join(cwd, 'tools/rg'), 0o755);
  put(cwd, 'a.js', 'needle');
  // Also through a folder outside the project that links into it
  const link = path.join(fixture(t), 'bin');
  fs.symlinkSync(path.join(cwd, 'tools'), link);
  const before = process.env.PATH;
  delete process.env.CODICO_NO_RIPGREP;
  try {
    for (const entry of [path.join(cwd, 'tools'), link]) {
      process.env.PATH = entry + path.delimiter + before;
      const w = new NodeWorkspace(cwd);
      assert.equal(await w.execute({ type: 'search_files', pattern: 'needle', isRegex: false }, signal), 'a.js:1: needle');
      assert.equal(fs.existsSync(marker), false, `the project's rg did not run (PATH: ${entry})`);
    }
  } finally { process.env.PATH = before; }
});

test('the portable walk says when it stopped before the end, also inside the last folder', async t => {
  const cwd = fixture(t);
  for (let i = 0; i < 10; i++) { put(cwd, `f${i}.js`, ''); }
  const w = new NodeWorkspace(cwd);
  assert.equal(await w.walk(cwd, () => false, signal, false, 5), true);
  assert.equal(await w.walk(cwd, () => false, signal, false, 50), false);
});
