'use strict';
// The chat as a person uses it: the packaged CLI in a simulated terminal, with a fake local model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { KEYS, ctrl, paste, fakeModel, start, tempDir, shellEscaped } = require('./helpers/terminalSession.js');

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const READY = /\? shortcuts/;
const long = Array.from({ length: 200 }, (_, i) => `export const value${i + 1} = ${i + 1};`).join('\n') + '\n';

/** A fake model that does what the message names. */
const script = ({ said, steps }) => {
  if (/make the long file/.test(said)) { return steps ? { text: 'Made it.' } : { tool: ['write_file', { filepath: 'values.txt', content: long }] }; }
  if (/make the note/.test(said)) { return steps ? { text: 'Note made.' } : { tool: ['write_file', { filepath: 'notes/zebra.md', content: '# Zebra\n' }] }; }
  if (/do three things/.test(said)) {
    return [{ tool: ['read_file', { filepath: 'readme.txt' }] }, { tool: ['run_terminal', { command: `"${process.execPath}" -e "setTimeout(()=>{},1500)"` }] },
      { tool: ['write_file', { filepath: 'last.txt', content: 'x\n' }] }, { text: 'All three done.' }][steps];
  }
  if (/count slowly/.test(said)) {
    // Prints a line, and the next one a second later.
    return steps ? { text: 'Counted.' } : { tool: ['run_terminal', { command: `"${process.execPath}" -e "console.log('counted one');setTimeout(()=>console.log('counted two'),1000)"` }] };
  }
  if (/read the web, then count/.test(said)) {
    return [{ tool: ['fetch_url', { url: 'http://127.0.0.1:9/' }] }, { tool: ['run_terminal', { command: 'npm --version' }] }, { text: 'Read and counted.' }][steps];
  }
  if (/which checks/.test(said)) { return { text: '<clarify>\nquestion: Which checks should run?\ntype: multi\noptions:\n- Tests\n- Lint\n- Types\n</clarify>' }; }
  if (/which database/.test(said)) { return { text: 'One thing first.\n\n<clarify>\nquestion: Which database should I use?\ntype: single\noptions:\n- PostgreSQL\n- SQLite\n</clarify>' }; }
  return { text: 'A short answer.' };
};

const setUp = async (t, options = {}) => {
  const { url, requests } = await fakeModel(t, script, options.models);
  const cwd = options.cwd ?? tempDir(t, 'codico-term-');
  const home = options.home ?? tempDir(t, 'codico-term-home-');
  return { cwd, home, url, requests, session: start(t, { url, cwd, home, ...options }) };
};

test('the chat in a terminal', { concurrency: 4 }, async t => {
  await Promise.all([
    t.test('an approval counts every hidden line, shows all of them, and pasted text does not answer it', async t => {
      const { cwd, session } = await setUp(t);
      await session.until(READY, 'the prompt');
      await session.type('make the long file', KEYS.enter);
      const card = await session.until(/Write values\.txt[\s\S]*?… (\d+) more lines not shown[\s\S]*v view it all/, 'the approval');
      const shown = (card[0].match(/\+export const value\d+ /g) ?? []).length;
      assert.equal(shown + Number(card[1]), 200, 'the lines shown and the lines counted are all 200');
      await session.send(paste('yes to all of it\r'));
      await session.send('v');
      await session.until(/1–\d+ of 200 lines/, 'the full view');
      await session.send(KEYS.end);
      await session.until(/value200 = 200;/, 'its last line');
      await session.send('q');
      assert.equal(fs.existsSync(path.join(cwd, 'values.txt')), false, 'nothing has approved it yet');
      await session.send(KEYS.enter);
      await session.until(/Made it\./, 'the end of the turn');
      assert.equal(fs.readFileSync(path.join(cwd, 'values.txt'), 'utf8'), long);
      await session.send(ctrl('o'));
      await session.until(/Write\(values\.txt\)[\s\S]*of \d+ lines/, 'the tool output in full');
      await session.send(KEYS.esc);
    }),

    t.test('an approval closes the full-screen view, and nothing printed meanwhile is lost', async t => {
      const cwd = tempDir(t, 'codico-term-');
      fs.writeFileSync(path.join(cwd, 'readme.txt'), 'the text of the file\n');
      const { session } = await setUp(t, { cwd });
      await session.until(READY, 'the prompt');
      await session.type('do three things', KEYS.enter);
      await session.until(/Allow this command\?[\s\S]*enter approve/, 'the first approval');
      await session.send(KEYS.enter);
      await session.send(ctrl('o'));
      await session.until(/Read\(readme\.txt\)[\s\S]*the text of the file/, 'the view, while the command runs');
      await session.until(/Completed with no output[\s\S]*Allow this change\?\s+Write last\.txt[\s\S]*enter approve/, 'the result and the next approval');
      await session.send(KEYS.enter);
      await session.until(/All three done\./, 'the end of the turn');
      assert.ok(fs.existsSync(path.join(cwd, 'last.txt')));
    }),

    t.test('a first run offers ways to get a model; a pasted key is saved and never shown', async t => {
      // Nothing answers at this address, and no provider has a key.
      const env = Object.fromEntries(Object.keys(process.env).filter(name => /_API_KEY$/.test(name)).map(name => [name, '']));
      const nowhere = tempDir(t, 'codico-term-path-');
      const { home, session } = await setUp(t, { args: ['--ollama-url', 'http://127.0.0.1:9'], env: { ...env, PATH: nowhere, Path: nowhere } });
      await session.until(/No model is set up on this computer yet[\s\S]*With an API key[\s\S]*With a free model/, 'the choices');
      await session.send(KEYS.enter);
      await session.until(/Which provider is the key from/, 'the providers');
      await session.type('openrouter', KEYS.enter);
      await session.until(/Paste the key/, 'the question for the key');
      await session.send(paste('sk-test-0123456789'));
      await session.send(KEYS.enter);
      await session.until(/Which OpenRouter model/, 'its models');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.codico', 'credentials.json'), 'utf8')), { OPENROUTER_API_KEY: 'sk-test-0123456789' });
      await session.type('sonnet 5.5', KEYS.enter);
      await session.until(/How should Codico work/, 'the mode question');
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8')).model, 'anthropic/claude-sonnet-5.5');
      assert.doesNotMatch(session.text(), /sk-test/, 'the key is not on the screen');
      await session.send(KEYS.enter);
      await session.until(READY, 'the prompt');
      assert.doesNotMatch(session.text(), /❯ \s*\n\s*agent ❯ \s*\n/, 'the Enter of the last question is not an empty message');
    }),

    t.test('a first run downloads a free model, or connects to another local server', async t => {
      const env = Object.fromEntries(Object.keys(process.env).filter(name => /_API_KEY$/.test(name)).map(name => [name, '']));
      const nowhere = tempDir(t, 'codico-term-path-');
      Object.assign(env, { PATH: nowhere, Path: nowhere });
      const cwd = tempDir(t, 'codico-term-');
      const settings = home => JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8'));

      // Ollama runs, without a model yet.
      const ollama = await fakeModel(t, script, []);
      const first = tempDir(t, 'codico-term-home-');
      const download = start(t, { url: ollama.url, cwd, home: first, env, args: ['--ollama-url', ollama.url] });
      await download.until(/2\. With a free model on this computer/, 'the choices');
      await download.send('2');
      await download.until(/has no model yet\. Download qwen2\.5-coder:7b\?/, 'the offer');
      await download.send(KEYS.enter);
      await download.until(/40%[\s\S]*qwen2\.5-coder:7b is ready[\s\S]*How should Codico work/, 'the download');
      assert.equal(settings(first).model, 'ollama/qwen2.5-coder:7b');
      await download.send(KEYS.enter);
      await download.until(READY, 'the prompt');
      await download.type('hello', KEYS.enter);
      await download.until(/A short answer\./, 'an answer from it');

      // Another server, at an address of its own; nothing answers at the usual one.
      const server = await fakeModel(t, script, ['local-model']);
      const second = tempDir(t, 'codico-term-home-');
      const connect = start(t, { url: server.url, cwd, home: second, env, args: ['--ollama-url', 'http://127.0.0.1:9'] });
      await connect.until(/4\. With another local server/, 'the choices');
      await connect.send('4');
      await connect.until(/Address: /, 'the question for the address');
      await connect.type(server.url.replace('http://', '') + '/v1', KEYS.enter);
      await connect.until(/Which model on this server\?[\s\S]*local-model/, 'its models');
      await connect.send(KEYS.enter);
      await connect.until(/How should Codico work/, 'the mode question');
      assert.deepEqual([settings(second).model, settings(second).ollamaUrl], ['ollama/local-model', server.url]);
      await connect.send(KEYS.enter);
      await connect.until(READY, 'the prompt');
      await connect.type('hello', KEYS.enter);
      await connect.until(/A short answer\./, 'an answer from it');
    }),

    t.test('typing searches the model list; a digit does not choose', async t => {
      const models = Array.from({ length: 40 }, (_, i) => `model-${String(i + 1).padStart(2, '0')}`);
      const { home, session } = await setUp(t, { models: ['test-model', ...models] });
      await session.until(READY, 'the prompt');
      await session.type('/model', KEYS.enter);
      await session.until(/Which model should Codico use[\s\S]*Add an API key|type to filter[\s\S]*\d+\/\d+/, 'the list');
      await session.type('32');
      await session.until(/› 32\s+❯\s+model-32/, 'the one that matches');
      assert.equal(fs.existsSync(path.join(home, '.codico', 'config.json')), false, 'nothing chosen yet');
      await session.send(KEYS.enter);
      await session.until(/Saved as your default model/, 'the choice');
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8')).model, 'ollama/model-32');
    }),

    t.test('files, folders, dropped files, questions, commands', async t => {
      const cwd = tempDir(t, 'codico-term-');
      fs.mkdirSync(path.join(cwd, 'src', '[slug]'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'Makefile'), 'all:\n');
      fs.writeFileSync(path.join(cwd, 'src', 'my file.js'), 'let mine = 1;\n');
      fs.writeFileSync(path.join(cwd, 'src', '[slug]', 'page.tsx'), 'export {}\n');
      const { requests, session } = await setUp(t, { cwd });
      await session.until(READY, 'the prompt');
      await session.send('/');
      await session.until(/1 of 2\d · ↑↓ for more/, 'that there are more commands');
      await session.send(ctrl('u'));
      await session.type('@myf');
      await session.until(/❯ @my file\.js/, 'the file');
      await session.send(KEYS.enter);
      await session.type('and @Makefile, @src', KEYS.esc);   // esc hides the list, so enter sends
      await session.send(KEYS.enter);
      const attached = await session.until(/attached ([^\n]+)/, 'what was attached');
      assert.match(attached[1], /src\/my file\.js, Makefile, src\/ \(2 files, listed\)/);
      await session.until(/A short answer\./, 'the answer');
      assert.match(JSON.stringify(requests.at(-1).messages.at(-1).content), /let mine = 1;/);
      const dropped = path.join(cwd, 'src', 'my file.js');
      await session.send(paste(process.platform === 'win32' ? `"${dropped}"` : shellEscaped(dropped)));
      await session.until(/@"src\/my file\.js"/, 'the dropped file as a mention');
      await session.send(ctrl('u'));
      await session.type('/modle', KEYS.enter);
      await session.until(/Unknown command \/modle\. Did you mean \/model\?/, 'the suggestion');
      await session.type('/exit', KEYS.enter);
      assert.equal(await session.exited, 0);
    }),

    t.test('a question is answered from a menu, for one answer or several, or typed', async t => {
      const { requests, session } = await setUp(t);
      const said = () => { const content = requests.at(-1).messages.findLast(m => m.role === 'user').content; return typeof content === 'string' ? content : content[0].text; };
      await session.until(READY, 'the prompt');
      await session.type('which database fits', KEYS.enter);
      await session.until(/\? Which database should I use\?[\s\S]*Waiting for your answer[\s\S]*1\. PostgreSQL\s+2\. SQLite\s+3\. Something else/, 'the menu');
      await session.send(KEYS.down);
      await session.send(KEYS.enter);
      await session.until(/agent ❯ SQLite\s[\s\S]*?A short answer\./, 'the answer sent');
      assert.equal(said(), 'SQLite');
      await session.type('which checks', KEYS.enter);
      await session.until(/\[ \] Something else/, 'the menu with marks');
      await session.send(' ');
      await session.send('3');
      await session.send(KEYS.enter);
      await session.until(/agent ❯ Tests, Types\s[\s\S]*?A short answer\./, 'both answers sent');
      await session.type('which database fits', KEYS.enter);
      await session.until(/3\. Something else/, 'the menu');
      await session.send(KEYS.esc);
      await session.until(/Type your answer\. The options were:\s+PostgreSQL · SQLite/, 'the options, to type another');
      await session.type('MySQL', KEYS.enter);
      await session.until(/A short answer\./, 'the reply');
      assert.equal(said(), 'MySQL');
      assert.doesNotMatch(session.text(), /<clarify>|free_input/);
    }),

    t.test('a command shows its output while it runs; always allowed, it asks no more, except after web content', async t => {
      const { cwd, home, session } = await setUp(t, { args: undefined });
      await session.until(READY, 'the prompt');
      await session.type('count slowly', KEYS.enter);
      await session.until(/a always allow…/, 'the approval');
      await session.send('a');
      await session.until(/What should not ask any more\?[\s\S]*only exactly this[\s\S]*Every command/, 'what can be allowed');
      await session.send(KEYS.enter);
      await session.until(/approved/, 'the approval');
      await session.until(/ {5}counted one\s*\S* Running…/, 'the first line while it runs');
      await session.until(/2 lines of output[\s\S]*Counted\./, 'the result');
      const saved = JSON.parse(fs.readFileSync(path.join(home, '.codico', 'workspaces.json'), 'utf8'))[process.platform === 'win32' ? cwd.toLowerCase() : cwd];
      assert.equal(saved.commands.length, 1);
      assert.match(saved.commands[0], /counted one/);
      const asked = () => (session.text().match(/Allow this command\?/g) ?? []).length;
      const before = asked();
      await session.type('count slowly', KEYS.enter);
      await session.until(/Counted\./, 'the second time');
      assert.equal(asked(), before, 'it did not ask again');
      await session.type('/permissions', KEYS.enter);
      await session.until(/enter forgets it/, 'the remembered command');
      await session.send(KEYS.esc);
      await session.until(/Without asking: /, 'what does not ask');
    }),

    t.test('a message sent right after a reply, while the changes are still being counted, is not lost',
      { skip: (!hasGit || process.platform === 'win32') && 'needs git and a shell script' }, async t => {
        // A git that takes its time, as in a large project.
        const slow = tempDir(t, 'codico-term-git-');
        const git = cp.execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        fs.writeFileSync(path.join(slow, 'git'), `#!/bin/sh\nsleep 0.15\nexec "${git}" "$@"\n`, { mode: 0o755 });
        const { requests, session } = await setUp(t, { env: { PATH: slow + path.delimiter + process.env.PATH } });
        await session.until(READY, 'the prompt');
        await session.type('make the note', KEYS.enter);
        await session.until(/Allow this change\?[\s\S]*enter approve/, 'the approval');
        await session.send(KEYS.enter);
        await session.until(/Note made\./, 'the reply');
        await session.type('and one more thing', KEYS.enter);
        await session.until(/agent ❯ and one more thing\s[\s\S]*A short answer\./, 'the answer to it');
        assert.equal(requests.at(-1).messages.at(-1).content, 'and one more thing');
      }),

    t.test('a remembered command asks again in a request that has read the web', async t => {
      const cwd = tempDir(t, 'codico-term-');
      const home = tempDir(t, 'codico-term-home-');
      fs.mkdirSync(path.join(home, '.codico'));
      fs.writeFileSync(path.join(home, '.codico', 'workspaces.json'), JSON.stringify({ [process.platform === 'win32' ? cwd.toLowerCase() : cwd]: { commands: ['npm --version'] } }));
      const { url } = await fakeModel(t, script);
      const session = start(t, { url, cwd, home, args: ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands', '--allow-web'] });
      await session.until(READY, 'the prompt');
      await session.type('read the web, then count', KEYS.enter);
      await session.until(/Always allowed here, but asked: this request has read web or MCP content\.\s+Run command: npm --version/, 'the question again');
      await session.send(KEYS.esc);
      await session.until(/Read and counted\./, 'the end of the turn');
    }),

    t.test('images dropped from anywhere, the effort level, and the search through what was typed', async t => {
      const elsewhere = tempDir(t, 'codico-term-images-');
      const image = path.join(elsewhere, 'my shot.png');
      fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==', 'base64'));
      const { requests, session } = await setUp(t);
      await session.until(READY, 'the prompt');
      await session.type('what is ');
      await session.send(paste(process.platform === 'win32' ? `"${image}"` : shellEscaped(image)));
      await session.until(/what is \[Image #1\]/, 'the image in the message');
      await session.send(KEYS.enter);
      await session.until(/attached Image #1 \(1 kB\)[\s\S]*A short answer\./, 'the answer');
      const content = requests.at(-1).messages.at(-1).content;
      assert.match(content.find(part => part.type === 'image_url').image_url.url, /^data:image\/png;base64,iVBOR/);
      await session.type('/effort', KEYS.enter);
      await session.until(/How hard should the model think\?[\s\S]*3\. High/, 'the levels');
      await session.send('3');
      await session.until(/Effort: high/, 'the level');
      await session.type('something about the parser', KEYS.enter);
      await session.until(/A short answer\./, 'the answer');
      assert.equal(requests.at(-1).reasoning_effort, 'high');
      await session.type('another thing', KEYS.enter);
      await session.until(/A short answer\./, 'the answer');
      await session.type('a draft');
      await session.send(ctrl('r'));
      await session.until(/search ❯/, 'the search');
      await session.type('PARS');
      await session.until(/❯ something about the parser\s+1 of 1/, 'what matches');
      await session.send(KEYS.enter);
      await session.until(/agent ❯ something about the parser/, 'it in the box');
      await session.send(ctrl('r'));
      await session.send(KEYS.esc);
      await session.until(/agent ❯ something about the parser/, 'the box as it was');
    }),

    t.test('a continued conversation is shown again, and can be gone back in', { skip: !hasGit && 'git is not installed' }, async t => {
      const cwd = tempDir(t, 'codico-term-');
      const home = tempDir(t, 'codico-term-home-');
      const first = await setUp(t, { cwd, home });
      await first.session.until(READY, 'the prompt');
      await first.session.type('make the note', KEYS.enter);
      await first.session.until(/Allow this change/, 'the approval');
      await first.session.send(KEYS.enter);
      await first.session.until(/1 file changed/, 'the end of the turn');
      await first.session.type('and a question', KEYS.enter);
      await first.session.until(/A short answer\./, 'the answer');
      await first.session.type('/exit', KEYS.enter);
      await first.session.exited;

      const id = fs.readdirSync(path.join(home, '.codico', 'sessions')).flatMap(dir => fs.readdirSync(path.join(home, '.codico', 'sessions', dir)))[0].slice(0, 8);
      const { session } = await setUp(t, { cwd, home, args: ['--resume', id, '--ollama-url', first.url, '--allow-edits', '--allow-commands'] });
      await session.until(/❯ make the note\s+● Write\(notes\/zebra\.md\)\s+Note made\.\s+❯ and a question\s+A short answer\.\s+── 2 requests restored/, 'the earlier conversation');
      await session.type('/diff', KEYS.enter);
      await session.until(/\+# Zebra/, 'what it changed');
      await session.type('/undo', KEYS.enter);
      await session.until(/Going back to before "make the note" changes:\s+delete\s+notes\/zebra\.md/, 'the request that changed something');
      await session.send(KEYS.enter);
      await session.until(/Put back: 1 file/, 'the undo');
      assert.equal(fs.existsSync(path.join(cwd, 'notes', 'zebra.md')), false);
    }),

    t.test('a new size draws the screen again, without the old input box', async t => {
      const { session } = await setUp(t, { columns: 100 });
      await session.until(READY, 'the prompt');
      await session.type('hello there', KEYS.enter);
      await session.until(/A short answer\.[\s\S]*Done/, 'the answer');
      const before = session.raw().length;
      await session.resize({ columns: 70, rows: 24 });
      const frame = session.raw().slice(before);
      assert.match(frame, /\x1b\[24;1H\x1b\[2K\x1b\[H/, 'every row is cleared first');
      assert.match(frame, /hello there[\s\S]*A short answer\.[\s\S]*─{69}(?!─)/, 'then the transcript and a box of the new width');
    }),
  ]);
});
