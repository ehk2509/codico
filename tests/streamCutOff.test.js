const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { streamDirect } = require('../out/directProviderClient.js');
const { streamOpenRouter } = require('../out/openRouterClient.js');
const { getNativeToolDefinitions } = require('../out/nativeTools.js');

// An OpenAI-compatible server whose reply stops inside a tool call's arguments
async function serve(t, finishReason) {
  const server = http.createServer((req, res) => {
    req.resume(); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = choice => res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
      send({ delta: { content: 'Writing it.' }, finish_reason: null });
      send({ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"filepath":"a.js","content":"module.exp' } }] }, finish_reason: null });
      send({ delta: {}, finish_reason: finishReason });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { protocol: 'http:', hostname: '127.0.0.1', port: server.address().port, path: '/v1/chat/completions' };
}
async function collect(endpoint) {
  const tools = getNativeToolDefinitions().filter(tool => tool.name === 'write_file');
  const chunks = [];
  for await (const chunk of streamDirect('key', [{ role: 'user', content: 'write a.js' }], 'deepseek', 'deepseek-chat', undefined, undefined, 'medium', undefined, tools, endpoint)) { chunks.push(chunk); }
  return chunks;
}

test('OpenAI-compatible: a tool call the output limit cut off ends as a length finish, not as an error', async t => {
  const chunks = await collect(await serve(t, 'length'));
  assert.equal(chunks.some(c => c.type === 'stream_error'), false);
  assert.equal(chunks.some(c => c.type === 'native_tool'), false, 'the unfinished call is not run');
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason === 'length'));
});

test('OpenAI-compatible: unfinished arguments in a reply that ended normally are still an error', async t => {
  const chunks = await collect(await serve(t, 'tool_calls'));
  assert.ok(chunks.some(c => c.type === 'stream_error' && /malformed native tool arguments for: write_file/.test(c.message)));
});

async function collectOpenRouter(endpoint) {
  const tools = getNativeToolDefinitions().filter(tool => tool.name === 'write_file');
  const chunks = [];
  for await (const chunk of streamOpenRouter('key', [{ role: 'user', content: 'write a.js' }], 'deepseek/deepseek-chat', undefined, undefined, 'medium', undefined, tools, endpoint)) { chunks.push(chunk); }
  return chunks;
}

test('OpenRouter: a tool call the output limit or an upstream error cut off is not reported as malformed', async t => {
  for (const reason of ['length', 'error']) {
    const chunks = await collectOpenRouter(await serve(t, reason));
    assert.equal(chunks.some(c => c.type === 'stream_error'), false, reason);
    assert.equal(chunks.some(c => c.type === 'native_tool'), false, `${reason}: the unfinished call is not run`);
    assert.ok(chunks.some(c => c.type === 'finish' && c.reason === reason), reason);
  }
});

test('OpenRouter: unfinished arguments in a reply that ended normally are still an error', async t => {
  const chunks = await collectOpenRouter(await serve(t, 'tool_calls'));
  assert.ok(chunks.some(c => c.type === 'stream_error' && /malformed native tool arguments for: write_file/.test(c.message)));
});
