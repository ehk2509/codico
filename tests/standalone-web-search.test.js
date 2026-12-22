'use strict';
// Web search in the CLI: the engine the person chose (auto: their SearXNG, else Brave with a key, else
// DuckDuckGo), and SearXNG, a free search engine of one's own, reached at its configured address.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const m = require('../dist/standalone.js');

const signal = () => new AbortController().signal;
const search = query => ({ type: 'web_search', query });

/** A SearXNG answering JSON (or refusing it, as it does by default). */
async function searxng(t, answer) {
  const asked = [];
  const server = http.createServer((request, response) => {
    asked.push(request.url);
    const result = answer(request);
    response.statusCode = result.status ?? 200;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result.body ?? {}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, asked };
}

test('a SearXNG address is taken as typed, and asked for JSON', () => {
  assert.equal(m.searxngBase('localhost:8888'), 'http://localhost:8888');
  assert.equal(m.searxngBase('https://search.example.org/searx/search'), 'https://search.example.org/searx');
  assert.equal(m.searxngBase(' http://127.0.0.1:8080/ '), 'http://127.0.0.1:8080');
  assert.equal(m.searxngBase('ftp://example.org'), undefined);
  assert.equal(m.searxngBase(''), undefined);
  assert.deepEqual(m.searchRequest('searxng', 'node  test', undefined, 'http://localhost:8888'), { url: 'http://localhost:8888/search?q=node%20test&format=json', headers: { Accept: 'application/json' } });
  assert.deepEqual(m.parseSearxng(JSON.stringify({ results: [
    { url: 'https://nodejs.org/api/test.html', title: 'Test runner | Node.js', content: 'The node:test module…' },
    { url: 'https://nodejs.org/api/test.html', title: 'the same again', content: '' },
    { url: 'javascript:alert(1)', title: 'not a page', content: '' },
  ] })), [{ title: 'Test runner | Node.js', url: 'https://nodejs.org/api/test.html', snippet: 'The node:test module…' }]);
});

test('searches go to SearXNG when its address is set: asked first, answered as results', async t => {
  const instance = await searxng(t, () => ({ body: { results: [{ url: 'https://nodejs.org/api/test.html', title: 'Test runner | Node.js', content: 'Run tests with node --test.' }] } }));
  const asked = [];
  const web = new m.CliWeb(async (kind, description) => { asked.push(description); return true; }, () => ({ engine: 'auto', searxngUrl: instance.url }));
  assert.equal(web.describe(), `SearXNG at ${instance.url}`);
  const found = await web.execute(search('node test runner'), signal());
  assert.match(found, /Test runner \| Node\.js\n\s+https:\/\/nodejs\.org\/api\/test\.html\n\s+Run tests with node --test\./);
  assert.match(found, /web search \(SearXNG\)/);
  assert.deepEqual(instance.asked, ['/search?q=node%20test%20runner&format=json']);
  assert.deepEqual(asked, [`Search the web for node test runner (sent to SearXNG at ${instance.url})`]);
  assert.equal(m.approvalKind('command', asked[0]), 'web', 'the same approval as any web request');
});

test('a SearXNG that refuses JSON, or does not answer, is explained', async t => {
  const refusing = await searxng(t, () => ({ status: 403 }));
  const web = new m.CliWeb(async () => true, () => ({ engine: 'searxng', searxngUrl: refusing.url }));
  assert.match(await web.execute(search('x'), signal()), /refused to answer in JSON\. Turn the format on in its settings\.yml \(search: formats: \[html, json\]\)/);
  const nowhere = new m.CliWeb(async () => true, () => ({ engine: 'searxng', searxngUrl: 'http://127.0.0.1:9' }));
  assert.match(await nowhere.execute(search('x'), signal()), /^SearXNG at http:\/\/127\.0\.0\.1:9 did not answer \(.+\)\. Is it running\?$/);
  const unset = new m.CliWeb(async () => true, () => ({ engine: 'searxng' }));
  const saved = process.env.SEARXNG_URL;
  delete process.env.SEARXNG_URL;
  t.after(() => { if (saved !== undefined) { process.env.SEARXNG_URL = saved; } });
  assert.match(await unset.execute(search('x'), signal()), /^Web search is not available: SearXNG is chosen but its address is not set: codico config set searxngUrl/);
});

test('auto: SearXNG if set, else Brave with a key, else DuckDuckGo; the settings are checked', t => {
  const saved = { brave: process.env.BRAVE_SEARCH_API_KEY, searx: process.env.SEARXNG_URL };
  t.after(() => { for (const [name, value] of [['BRAVE_SEARCH_API_KEY', saved.brave], ['SEARXNG_URL', saved.searx]]) { if (value === undefined) { delete process.env[name]; } else { process.env[name] = value; } } });
  delete process.env.BRAVE_SEARCH_API_KEY;
  delete process.env.SEARXNG_URL;
  const engine = choice => new m.CliWeb(async () => true, () => choice).describe();
  assert.equal(engine({ engine: 'auto' }), 'DuckDuckGo');
  process.env.BRAVE_SEARCH_API_KEY = 'key';
  assert.equal(engine({ engine: 'auto' }), 'Brave Search');
  assert.equal(engine({ engine: 'auto', searxngUrl: 'localhost:8888' }), 'SearXNG at http://localhost:8888');
  assert.equal(engine({ engine: 'duckduckgo', searxngUrl: 'localhost:8888' }), 'DuckDuckGo');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-websearch-')), 'config.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  assert.equal(m.setUserConfig('searxngUrl', 'localhost:8888', file).searxngUrl, 'http://localhost:8888');
  assert.equal(m.setUserConfig('webSearch', 'searxng', file).webSearch, 'searxng');
  assert.throws(() => m.setUserConfig('webSearch', 'google', file), /webSearch must be auto, duckduckgo, brave or searxng/);
  assert.throws(() => m.setUserConfig('searxngUrl', 'ftp://x', file), /searxngUrl must be an http\(s\) address/);
});
