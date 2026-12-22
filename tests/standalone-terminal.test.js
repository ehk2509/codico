'use strict';
// The chat as a person uses it: the packaged CLI in a simulated terminal, with a fake local model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { KEYS, ctrl, paste, fakeModel, start, tempDir, shellEscaped, plain } = require('./helpers/terminalSession.js');
const { displayWidth } = require('../dist/standalone.js');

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
  if (/Lead a team for this task/.test(said)) {
    return [{ tool: ['team', { action: 'start', role: 'writer', name: 'notes', text: 'Write NOTES.md with the line: ready.' }] }, { tool: ['team', { action: 'wait' }] },
      { tool: ['team', { action: 'merge', worker: 'notes' }] }, { text: 'The team is done.' }][steps];
  }
  if (/^\[Agent: writer\]/.test(said)) { return steps ? { text: 'Wrote NOTES.md.' } : { tool: ['write_file', { filepath: 'NOTES.md', content: 'ready\n' }] }; }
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
      await session.until(/The proposed change · 1 file · \+200 −0[\s\S]* 1 \+ export const value1 = 1;/, 'the full view, with line numbers');
      await session.send(KEYS.end);
      await session.until(/value200 = 200;/, 'its last line');
      await session.send('q');
      assert.equal(fs.existsSync(path.join(cwd, 'values.txt')), false, 'nothing has approved it yet');
      await session.send(KEYS.enter);
      await session.until(/Made it\./, 'the end of the turn');
      assert.equal(fs.readFileSync(path.join(cwd, 'values.txt'), 'utf8'), long);
      await session.send(ctrl('o'));
      await session.until(/▾ \S+ Write\(values\.txt\) {2}\+200 −0\s+\+export const value1 = 1;/, 'the step, open');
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
      await session.until(/▸ \S+ Read\(readme\.txt\)[\s\S]*▾ … Bash\([\s\S]*no output yet/, 'the view, while the command runs');
      await session.send('a');
      await session.until(/▾ \S+ Read\(readme\.txt\)[\s\S]*the text of the file/, 'every step open');
      await session.until(/Completed with no output[\s\S]*Allow this change\?\s+Write last\.txt[\s\S]*enter approve/, 'the result and the next approval');
      // An Enter meant for the view that was open a moment ago does not approve what took its place.
      await session.send(KEYS.enter);
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.ok(!fs.existsSync(path.join(cwd, 'last.txt')), 'not approved by it');
      await new Promise(resolve => setTimeout(resolve, 600));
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
      // The models offered depend on the computer: the test names its own.
      await download.until(/This computer: \d+ GB of memory[\s\S]*Ollama has no model yet\. Which one should Codico download\?[\s\S]*Another model…/, 'the offer');
      await download.type('Another');
      await download.send(KEYS.enter);
      await download.until(/Its name in Ollama/, 'the question for its name');
      await download.type('qwen2.5-coder:7b', KEYS.enter);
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
      await session.until(/1 of \d\d · ↑↓ for more/, 'that there are more commands');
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
      await session.until(/Changes in this conversation · 1 file · \+1 −0[\s\S]*1 \+ # Zebra/, 'what it changed');
      await session.send(KEYS.esc);
      await session.until(/\+1 −0 +notes\/zebra\.md/, 'the list of files');
      await session.type('/diff --print', KEYS.enter);
      await session.until(/\+# Zebra/, 'the same in the transcript');
      await session.type('/undo', KEYS.enter);
      await session.until(/Going back to before "make the note" changes:\s+delete\s+notes\/zebra\.md/, 'the request that changed something');
      await session.send(KEYS.enter);
      await session.until(/Put back: 1 file/, 'the undo');
      assert.equal(fs.existsSync(path.join(cwd, 'notes', 'zebra.md')), false);
    }),

    t.test('ctrl+p finds commands, settings and shortcuts; a theme and a key of one\'s own are kept', async t => {
      const { home, session } = await setUp(t);
      const settings = () => JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8'));
      await session.until(READY, 'the prompt');
      await session.send(ctrl('p'));
      await session.until(/Find[\s\S]*\/model[\s\S]*type to filter/, 'the list');
      await session.type('amber');
      await session.until(/❯ Theme: Amber/, 'the theme');
      await session.send(KEYS.enter);
      await session.until(/Theme: Amber/, 'the choice');
      assert.equal(settings().theme, 'amber');
      await session.type('/keys', KEYS.enter);
      await session.until(/Search the conversation +ctrl\+f/, 'the shortcuts');
      await session.send('2');
      await session.until(/Press the new key for "search the conversation"/, 'the question for the key');
      await session.send('x');
      await session.until(/Use ctrl or alt with a letter/, 'that x is for typing');
      await session.send(KEYS.enter);
      await session.until(/Press the new key/, 'the question again');
      await session.send(ctrl('g'));
      await session.until(/❯ 2\. Search the conversation +ctrl\+g · yours/, 'the new key');
      await session.send(KEYS.esc);
      await session.type('hello', KEYS.enter);
      await session.until(/A short answer\.[\s\S]*Done/, 'an answer');
      await session.send(ctrl('g'));
      await session.until(/Conversation · 1 request[\s\S]*search ❯/, 'the conversation');
      await session.type('SHORT', KEYS.enter);
      await session.until(/"short" 1 of 1/, 'what was found');
      await session.send(KEYS.esc);
      await session.send(KEYS.esc);
      await session.type('/settings maxSteps', KEYS.enter);
      await session.until(/maxSteps \(now 50/, 'the question for the value');
      await session.type('70', KEYS.enter);
      await session.until(/maxSteps: 70/, 'the setting');
      assert.equal(settings().maxSteps, 70);
      await session.type('/settings nothing', KEYS.enter);
      await session.until(/No setting "nothing"/, 'the names there are');
    }),

    t.test('models marked with tab come first, and alt+m goes through them', async t => {
      const { home, requests, session } = await setUp(t, { models: ['test-model', 'alpha', 'beta', 'gamma'] });
      await session.until(READY, 'the prompt');
      await session.type('/model', KEYS.enter);
      await session.until(/gamma/, 'the list');
      await session.type('gam');
      await session.send(KEYS.tab);
      await session.until(/★ gamma/, 'the star');
      await session.send(ctrl('c'));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8')).favoriteModels, ['ollama/gamma']);
      await session.send('\x1bm');
      await session.until(/model: gamma/, 'the model');
      await session.type('hello', KEYS.enter);
      await session.until(/A short answer\./, 'an answer');
      assert.equal(requests.at(-1).model, 'gamma');
      await session.type('/model', KEYS.enter);
      await session.until(/❯ ★ gamma/, 'the favourite first');
    }),

    t.test('a menu opened while Codico works: what is printed and asked meanwhile waits for it', async t => {
      const cwd = tempDir(t, 'codico-term-');
      fs.writeFileSync(path.join(cwd, 'readme.txt'), 'the text of the file\n');
      const { session } = await setUp(t, { cwd });
      await session.until(READY, 'the prompt');
      await session.type('do three things', KEYS.enter);
      await session.until(/Allow this command\?[\s\S]*enter approve/, 'the first approval');
      await session.send(KEYS.enter);
      await session.send(ctrl('p'));
      await session.until(/type to filter/, 'the menu, while the command runs');
      const from = session.text().length;
      await new Promise(resolve => setTimeout(resolve, 2200));
      assert.doesNotMatch(session.text().slice(from), /Completed|Allow/, 'nothing is drawn into the menu');
      await session.send(KEYS.esc);
      await session.until(/Completed with no output[\s\S]*Allow this change\?\s+Write last\.txt[\s\S]*enter approve/, 'what waited');
      await new Promise(resolve => setTimeout(resolve, 900));
      await session.send(KEYS.enter);
      await session.until(/All three done\./, 'the end of the turn');
    }),

    t.test('the colours suit the background the terminal names; its answer is not typed', async t => {
      const answer = '\x1b]11;rgb:ffff/ffff/ffff\x07';
      const env = { NO_COLOR: '', FORCE_COLOR: '1', COLORTERM: 'truecolor' };
      const { session } = await setUp(t, { env });
      for (let i = 0; i < 200 && !session.raw().includes('\x1b]11;?\x07'); i++) { await new Promise(resolve => setTimeout(resolve, 10)); }
      await session.send(answer);
      await session.until(READY, 'the prompt');
      assert.match(session.raw(), /\x1b\[38;2;5;80;174m/, 'the accent of the light theme');
      assert.doesNotMatch(session.text(), /rgb:/);
      await session.type('hello', KEYS.enter);
      await session.until(/agent ❯ hello\s[\s\S]*A short answer\./, 'the answer to exactly that');
      // A theme that was chosen stays, and the terminal is not asked.
      const home = tempDir(t, 'codico-term-home-');
      fs.mkdirSync(path.join(home, '.codico'));
      fs.writeFileSync(path.join(home, '.codico', 'config.json'), '{"theme":"amber"}');
      const chosen = (await setUp(t, { env, home })).session;
      await chosen.until(READY, 'the prompt');
      assert.doesNotMatch(chosen.raw(), /\x1b\]11;\?/);
      assert.match(chosen.raw(), /\x1b\[38;2;255;193;77m/, 'the accent of Amber');
    }),

    t.test('in a narrow terminal nothing is wider than it', async t => {
      await Promise.all([68, 50].map(async columns => {
        const { session } = await setUp(t, { columns });
        await session.until(READY, 'the prompt');
        await session.send('?');
        await session.until(/more: \/help/, 'the shortcuts');
        await session.send(KEYS.esc);
        await session.type('make the note', KEYS.enter);
        await session.until(/Allow this change\?[\s\S]*esc deny/, 'the approval');
        await session.send(KEYS.enter);
        await session.until(/Note made\./, 'the reply');
        for (const [command, seen] of [['/help', /Just say what/], ['/status', /max steps/], ['/settings', /\? Settings\n/], ['/diff', /Zebra|has not changed/]]) {
          await session.until(READY, 'the prompt');
          await session.type(command, KEYS.enter);
          await session.until(seen, command);
          await session.send(KEYS.esc);
        }
        // Each row as it was drawn: from one placing of the cursor, or line break, to the next.
        // eslint-disable-next-line no-control-regex
        const rows = session.raw().split(/\x1b\[\d*(?:;\d+)?[HA]|\x1b[78]|\r|\n/).map(row => plain(row));
        const wide = rows.filter(row => displayWidth(row) > columns);
        assert.deepEqual(wide.map(row => row.trim()).filter(row => !/^\S+$/.test(row)), [], `at ${columns} columns`);
      }));
    }),

    t.test('the wide layout: tasks and changes beside the conversation, scrolled and opened from the keyboard or the mouse', async t => {
      const home = tempDir(t, 'codico-term-home-');
      fs.mkdirSync(path.join(home, '.codico'));
      fs.writeFileSync(path.join(home, '.codico', 'config.json'), '{"layout":"standard"}');
      const { session } = await setUp(t, { home, columns: 130, rows: 24 });
      await session.shows(/│ Session\n[\s\S]*│ {3}test-model/, 'the panel');
      await session.type('make the long file', KEYS.enter);
      await session.shows(/Allow this change\?[\s\S]*enter approve/, 'the approval');
      await session.send(KEYS.enter);
      await session.shows(/Changes +\+200 −0 *\n.*│ {3}values\.txt +\+200/, 'the changed file in the panel');
      await session.shows(/Made it\.[\s\S]*Done/, 'the end of the turn');
      const wide = session.screen();
      assert.equal(wide.length, 24);
      const edge = wide.map(row => row.indexOf('│ ', 60)).filter(at => at >= 0);
      assert.equal(new Set(edge).size, 1, 'the panel has a straight edge');
      assert.ok(wide.every(row => row.length <= 130));
      // Scrolling moves the conversation only.
      await session.send(KEYS.pageUp);
      await session.shows(/↓ \d+ more rows · pgdn · end/, 'that there is more below');
      await session.type('typed meanwhile');
      await session.shows(/↓ \d+ more rows[\s\S]*❯ typed meanwhile/, 'the place kept while typing');
      await session.send(KEYS.end);
      await session.shows(/Made it\.[\s\S]*❯ typed meanwhile/, 'the end again');
      await session.send('\x1b[<64;20;5M\x1b[<64;20;5M');
      await session.shows(/↓ 6 more rows/, 'the wheel');
      assert.doesNotMatch(session.screen().join('\n'), /\[<|;20;/, 'nothing of it is typed');
      await session.send(KEYS.pageDown);
      await session.send(ctrl('u'));
      // The panel with the keyboard, then with a click.
      await session.send(ctrl('b'));
      await session.shows(/│ ❯ values\.txt/, 'the file chosen');
      await session.send(KEYS.enter);
      await session.shows(/^● Changes in this conversation · 1 file[\s\S]*1 \+ export const value1 = 1;/, 'its changes');
      await session.send(KEYS.esc);
      await session.shows(/│ Session[\s\S]*Made it\./, 'the conversation again');
      await session.send(KEYS.esc);
      const row = session.screen().findIndex(text => /│ {3}values\.txt/.test(text)) + 1;
      await session.send(`\x1b[<0;110;${row}M\x1b[<0;110;${row}m`);
      await session.shows(/^● Changes in this conversation/, 'the same by a click');
      await session.send(KEYS.esc);
      // The panel's edge, dragged to the left: a wider panel, kept for the next sessions.
      const edgeBefore = edge[0];
      await session.send(`\x1b[<0;${edgeBefore + 1};5M\x1b[<0;${edgeBefore - 19};5m`);
      await session.shows(/panel: \d+% of the width/, 'the new width');
      const edgeAfter = session.screen().map(text => text.indexOf('│ ', 40)).filter(at => at >= 0)[0];
      assert.ok(edgeAfter < edgeBefore - 10, `the edge moved from ${edgeBefore} to ${edgeAfter}`);
      assert.match(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8'), /"panelWidth": ?\d+/);
      // A narrower terminal has no room for the panel, and shows the same in full screen.
      await session.resize({ columns: 90, rows: 24 });
      await session.shows(/Made it\.[\s\S]*─{89}\nagent ❯/, 'one column');
      await session.send(ctrl('b'));
      await session.shows(/^● Overview\nSession[\s\S]*values\.txt +\+200/, 'the overview');
      await session.send(KEYS.esc);
      // A menu, then the way out: the conversation is on the terminal's own screen afterwards.
      await session.type('/mode', KEYS.enter);
      await session.shows(/\? How should Codico work\?[\s\S]*4\. Auto/, 'a menu in place of the box');
      await session.send(KEYS.esc);
      await session.type('/exit', KEYS.enter);
      assert.equal(await session.exited, 0);
      const after = session.scrollback().join('\n');
      assert.match(after, /agent ❯ make the long file[\s\S]*Made it\.[\s\S]*Session saved/);
      assert.doesNotMatch(after, /│ Session/);
      assert.match(session.raw(), /\x1b\[\?1000l[\s\S]*\x1b\[\?1049l/, 'the mouse and the screen are given back');
    }),

    t.test('/layout changes between the layouts and keeps the conversation in both', async t => {
      const { home, session } = await setUp(t, { columns: 120, rows: 30 });
      const saved = () => JSON.parse(fs.readFileSync(path.join(home, '.codico', 'config.json'), 'utf8')).layout;
      await session.until(/has room for tasks and changes beside the conversation: \/layout/, 'the hint, once');
      await session.type('hello', KEYS.enter);
      await session.shows(/A short answer\.[\s\S]*Done/, 'an answer');
      await session.type('/layout', KEYS.enter);
      await session.shows(/1\. Compact ✓[\s\S]*3\. Advanced/, 'the layouts');
      await session.send('3');
      await session.shows(/hello[\s\S]*A short answer\.[\s\S]*Layout: advanced[\s\S]*agent ❯/, 'what was said before');
      await session.shows(/│ Session/, 'the panel');
      assert.equal(saved(), 'advanced');
      await session.type('do three things', KEYS.enter);
      await session.shows(/Allow this command\?/, 'the approval');
      await session.shows(/│ Steps +2/, 'the steps');
      await session.send(KEYS.esc);
      await session.shows(/Allow this change\?/, 'the next one');
      await session.send(KEYS.esc);
      await session.shows(/All three done\./, 'the end of the turn');
      await session.shows(/✗ Bash\(.*0\.\ds/, 'how each went, and how long it took');
      await session.type('/layout compact', KEYS.enter);
      await session.shows(/All three done\.[\s\S]*Layout: compact/, 'the compact layout, with all of it');
      assert.doesNotMatch(session.screen().join('\n'), /│ Session/);
      const all = session.scrollback().join('\n');
      assert.equal(all.match(/A short answer\./g).length, 1, 'nothing twice');
      assert.equal(saved(), 'compact');
      if (process.platform === 'win32') { return; }   // a signal ends a program there without a word
      await session.type('/layout standard', KEYS.enter);
      await session.shows(/│ Session/, 'the panel');
      session.kill('SIGTERM');
      assert.equal(await session.exited, 143);
      assert.match(session.raw(), /\x1b\[\?1000l\x1b\[\?1049l\x1b\[\?25h[\s\S]*$/, 'ended from outside, it gives the terminal back');
      assert.match(session.scrollback().join('\n'), /Layout: standard/);
    }),

    t.test('/web turns the web tools on and off, and /status says where searches go', async t => {
      const { session } = await setUp(t);
      await session.until(READY, 'the prompt');
      await session.type('/status', KEYS.enter);
      await session.shows(/web +off \(\/web turns it on\)/, 'off at the start');
      await session.type('/web', KEYS.enter);
      await session.shows(/Web on: Codico can search \((?:DuckDuckGo|Brave Search|SearXNG[^)]*)\) and read pages\./, 'on');
      await session.type('/status', KEYS.enter);
      await session.shows(/web +on · (?:DuckDuckGo|Brave Search|SearXNG)/, 'where searches go');
      await session.type('/web off', KEYS.enter);
      await session.shows(/Web off: Codico cannot search or read pages\./, 'off again');
    }),

    t.test('/team: an agent works in a copy of its own, and its work comes in once approved', { skip: !hasGit && 'git is not installed' }, async t => {
      const { cwd, session } = await setUp(t);
      await session.until(READY, 'the prompt');
      await session.type('/team write the notes', KEYS.enter);
      await session.until(/Team\(start notes: Write NOTES\.md[\s\S]*Started notes \(writer\)/, 'the agent');
      await session.until(/notes has finished · \d+s · 1 step · 1 file \+1 −0/, 'its end');
      await session.until(/\? notes asks: Allow this change\?\s+Bring notes' work into the project: 1 file \+1 −0\s+\+ NOTES\.md/, 'the question to bring it in');
      assert.equal(fs.existsSync(path.join(cwd, 'NOTES.md')), false, 'not before it is approved');
      await session.send(KEYS.enter);
      await session.until(/Brought in notes' work: NOTES\.md[\s\S]*The team is done\./, 'the end');
      assert.equal(fs.readFileSync(path.join(cwd, 'NOTES.md'), 'utf8'), 'ready\n');
      await session.send(ctrl('g'));
      await session.until(/\? Agents\s+❯ 1\. ✓ notes +writer · its work is in/, 'the agents');
      await session.send(KEYS.enter);
      await session.until(/See what it does[\s\S]*See its changes/, 'what can be done with it');
      await session.send(KEYS.enter);
      await session.until(/● notes · 1 request · 1 step · writer · done[\s\S]*Write NOTES\.md with the line: ready\./, 'its own conversation');
      await session.send(KEYS.esc);
      await session.type('/exit', KEYS.enter);
      assert.equal(await session.exited, 0);
      assert.doesNotMatch(session.text(), /was not brought in/);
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
