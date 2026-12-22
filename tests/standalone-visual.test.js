'use strict';
// Visual regressions in the CLI's browser: a page's look saved as a baseline, and later compared with it.
// Chromium compares the pixels; the model is told how much changed, where, and around which elements.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const m = require('../dist/standalone.js');

/** A Chrome or Chromium installed here, or undefined (the tests that need one are skipped). */
const chrome = [
  process.env.CODICO_CHROME_PATH,
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].find(file => file && fs.existsSync(file));
const needsChrome = { skip: !chrome && 'no Chrome or Chromium here' };

const tempDir = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
};

/** A page that says what `look()` gives. */
async function site(t, look) {
  const server = http.createServer((request, response) => { response.setHeader('content-type', 'text/html'); response.end(look()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/`;
}

const page = button => `<!doctype html><html><body style="margin:0;font:16px sans-serif;width:600px">
  <h1 style="margin:20px">Welcome back</h1>
  <p style="margin:20px">Sign in to see your projects.</p>
  <button id="go" style="margin:20px;padding:10px 20px;background:${button.colour};color:white;border:0">${button.text}</button>
</body></html>`;

test('a PNG says its size in its header', () => {
  const png = Buffer.alloc(33);
  png.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'latin1');
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  assert.deepEqual(m.pngSize(png), { width: 1280, height: 720 });
  assert.deepEqual(m.pngSize(Buffer.from('not a png')), { width: 0, height: 0 });
});

test('the look of a page is saved, then compared: what changed, where, and around what', needsChrome, async t => {
  const folder = tempDir(t, 'codico-visual-');
  let button = { text: 'Sign in', colour: '#2a7' };
  const url = await site(t, () => page(button));
  const asked = [];
  let allow = true;
  const browser = new m.CliBrowser(async (kind, description) => { asked.push([kind, description]); return allow; }, chrome, true, folder);
  t.after(() => browser.close());
  const run = tool => browser.execute(tool, new AbortController().signal);
  await run({ type: 'browser_navigate', url });

  // The first time: saved, after asking.
  const saved = await run({ type: 'browser_screenshot', baseline: 'home' });
  assert.match(saved, /^Saved the baseline home: \.codico\/visual\/home\.png \(\d+×\d+\)\. Compare the page with it later/);
  assert.ok(fs.existsSync(path.join(folder, '.codico', 'visual', 'home.png')));
  assert.equal(asked.at(-1)[0], 'write');
  assert.match(asked.at(-1)[1], /^Save the look of http:\/\/127\.0\.0\.1:\d+\/ as the baseline \.codico\/visual\/home\.png/);

  // The same page: nothing differs.
  assert.match(await run({ type: 'browser_screenshot', baseline: 'home' }), /^Compared with the baseline home \(\.codico\/visual\/home\.png\): no pixel differs\. The page is \d+×\d+, as in the baseline\.$/);

  // Another button: what changed is found, with the element it is in.
  button = { text: 'Create an account', colour: '#c33' };
  await run({ type: 'browser_navigate', url });
  const changed = await run({ type: 'browser_screenshot', baseline: 'home' });
  assert.match(changed, /^Compared with the baseline home \(\.codico\/visual\/home\.png\): [\d.]+% of the page differs \([\d,]+ of [\d,]+ pixels\), in \d+ areas?:\n- x \d+–\d+, y \d+–\d+, around <button#go> "Create an account"/);
  const marked = /Differences are marked in red in (.+?\.diff\.png); the page as it is now: (.+?\.png)\./.exec(changed);
  assert.ok(marked, changed);
  assert.equal(fs.readFileSync(marked[1]).toString('latin1', 1, 4), 'PNG', 'an image of the differences');
  assert.ok(fs.existsSync(marked[2]));
  assert.doesNotMatch(changed, /Welcome back/, 'the heading did not change');

  // Only the button: compared on its own.
  const element = await run({ type: 'browser_screenshot', baseline: 'button', selector: '#go' });
  assert.match(element, /^Saved the baseline button: \.codico\/visual\/button\.png/);

  // Not approved: nothing is saved.
  allow = false;
  assert.equal(await run({ type: 'browser_screenshot', baseline: 'home', update: true }), 'Denied: the baseline was not saved');
  // The change is intended: it becomes the baseline.
  allow = true;
  assert.match(await run({ type: 'browser_screenshot', baseline: 'home', update: true }), /^Replaced the baseline home/);
  assert.match(await run({ type: 'browser_screenshot', baseline: 'home' }), /no pixel differs/);
});

test('the agent is told how to compare, and its calls are read with their baseline', () => {
  assert.deepEqual(m.nativeToolCallToToolCall({ id: '1', name: 'browser_screenshot', arguments: { baseline: 'home', update: true, selector: '#go' } }),
    { type: 'browser_screenshot', baseline: 'home', update: true, selector: '#go' });
  assert.deepEqual(m.nativeToolCallToToolCall({ id: '2', name: 'browser_screenshot', arguments: { baseline: '../../etc/passwd' } }), { type: 'browser_screenshot' }, 'a name, not a path');
  assert.deepEqual(m.parseToolCalls('```browser_screenshot\nbaseline: home\n```').map(call => call.baseline), ['home']);
});
