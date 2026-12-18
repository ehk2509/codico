const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { claudeModelVersion, claudeRequestOptions, streamDirect } = require('../out/directProviderClient.js');

test('Claude model IDs are read as family and version, dated or not', () => {
  assert.deepEqual(claudeModelVersion('claude-opus-5-5'), { family: 'opus', version: 5.5 });
  assert.deepEqual(claudeModelVersion('claude-opus-4-1-20250805'), { family: 'opus', version: 4.1 });
  assert.deepEqual(claudeModelVersion('claude-sonnet-4-20250514'), { family: 'sonnet', version: 4 });
  assert.deepEqual(claudeModelVersion('claude-fable-5-2'), { family: 'fable', version: 5.2 });
  assert.equal(claudeModelVersion('claude-3-7-sonnet-latest'), undefined);
});

test('Claude request options follow the model: output room, effort, visible thinking', () => {
  const env = {};
  assert.deepEqual(claudeRequestOptions('claude-opus-5-5', 'high', false, env),
    { max_tokens: 32000, thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } });
  assert.deepEqual(claudeRequestOptions('claude-opus-4-7', 'low', false, env), { max_tokens: 32000, output_config: { effort: 'low' } },
    'thinking stays off where it is off by default');
  assert.deepEqual(claudeRequestOptions('claude-sonnet-4-5', 'medium', false, env), { max_tokens: 32000 }, 'no effort where the API refuses it');
  assert.deepEqual(claudeRequestOptions('claude-haiku-4-5', 'medium', false, env), { max_tokens: 32000 });
  assert.deepEqual(claudeRequestOptions('claude-3-7-sonnet-latest', 'medium', false, env), { max_tokens: 8192 });
  assert.deepEqual(claudeRequestOptions('claude-opus-5-5', 'medium', true, env), { max_tokens: 32000 }, 'plain');
  assert.equal(claudeRequestOptions('claude-opus-5-5', 'medium', false, { CODICO_MAX_OUTPUT_TOKENS: '64000' }).max_tokens, 64000);
});

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
function reply(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(sse('message_start', { message: { usage: { input_tokens: 10, cache_read_input_tokens: 90 } } }));
  res.write(sse('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }));
  res.write(sse('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Plan the change.' } }));
  res.write(sse('content_block_stop', { index: 0 }));
  res.write(sse('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }));
  res.write(sse('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Done.' } }));
  res.write(sse('content_block_stop', { index: 1 }));
  res.write(sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }));
  res.end(sse('message_stop', {}));
}
async function withClaude(t, answer) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', d => raw += d); req.on('end', () => { const body = JSON.parse(raw); bodies.push(body); answer(body, res, bodies.length); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { bodies, endpoint: { protocol: 'http:', hostname: '127.0.0.1', port: server.address().port, path: '/v1/messages' } };
}
async function collect(iterable) { const chunks = []; for await (const chunk of iterable) { chunks.push(chunk); } return chunks; }
const ask = (model, endpoint, effort = 'medium') =>
  collect(streamDirect('key', [{ role: 'user', content: 'go' }], 'anthropic', model, undefined, undefined, effort, 'system', [], endpoint));

test('a Claude 5 request carries the output room, effort and thinking summary, and the summary is shown', async t => {
  const { bodies, endpoint } = await withClaude(t, (body, res) => reply(res));
  const chunks = await ask('claude-opus-5', endpoint, 'high');
  assert.equal(bodies[0].max_tokens, 32000);
  assert.deepEqual(bodies[0].thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(bodies[0].output_config, { effort: 'high' });
  assert.deepEqual(bodies[0].cache_control, { type: 'ephemeral' });
  assert.ok(chunks.some(c => c.type === 'thinking' && c.text === 'Plan the change.'));
  assert.ok(chunks.some(c => c.type === 'content' && c.text === 'Done.'));
  assert.ok(chunks.some(c => c.type === 'usage' && c.cachedTokens === 90));
});

test('a model that refuses thinking or effort is asked again without them, once per session', async t => {
  const { bodies, endpoint } = await withClaude(t, (body, res) => {
    if (body.thinking || body.output_config) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking.display: Extra inputs are not permitted' } }));
    }
    reply(res);
  });
  const chunks = await ask('claude-sonnet-5-5', endpoint);
  assert.ok(chunks.some(c => c.type === 'content' && c.text === 'Done.'));
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].thinking, undefined);
  assert.equal(bodies[1].output_config, undefined);
  assert.equal(bodies[1].tools, undefined);
  await ask('claude-sonnet-5-5', endpoint);
  assert.equal(bodies.length, 3, 'the next request goes plain at once');
});

test('an output-token rate limit gets the old allowance instead of failing every request', async t => {
  const { bodies, endpoint } = await withClaude(t, (body, res) => {
    if (body.max_tokens > 8192) {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed the rate limit for your organization of 8,000 output tokens per minute.' } }));
    }
    reply(res);
  });
  const chunks = await ask('claude-haiku-5-5', endpoint);
  assert.ok(chunks.some(c => c.type === 'content' && c.text === 'Done.'));
  assert.deepEqual(bodies.map(b => b.max_tokens), [32000, 8192]);
  assert.deepEqual(bodies[1].output_config, { effort: 'medium' }, 'the other options stay');
});

test('a tool call the output limit cut off ends as a max_tokens finish, not as an error', async t => {
  const { endpoint } = await withClaude(t, (body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('message_start', { message: { usage: { input_tokens: 10 } } }));
    res.write(sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'write_file', input: {} } }));
    res.write(sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"filepath":"a.js","content":"module.exp' } }));
    res.write(sse('content_block_stop', { index: 0 }));
    res.write(sse('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 32000 } }));
    res.end(sse('message_stop', {}));
  });
  const chunks = await ask('claude-opus-4-8', endpoint);
  assert.equal(chunks.some(c => c.type === 'stream_error'), false);
  assert.equal(chunks.some(c => c.type === 'native_tool'), false);
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason === 'max_tokens'));
});

test('a refusal that stops a tool call midway is reported as the refusal, not as malformed arguments', async t => {
  const { endpoint } = await withClaude(t, (body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('message_start', { message: { usage: { input_tokens: 10 } } }));
    res.write(sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'run_command', input: {} } }));
    res.write(sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"nm' } }));
    res.write(sse('content_block_stop', { index: 0 }));
    res.write(sse('message_delta', { delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }, usage: { output_tokens: 9 } }));
    res.end(sse('message_stop', {}));
  });
  const chunks = await ask('claude-opus-5-5', endpoint);
  assert.equal(chunks.some(c => c.type === 'stream_error'), false);
  assert.equal(chunks.some(c => c.type === 'native_tool'), false);
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason === 'refusal' && c.detail === 'cyber'));
});

test('malformed tool arguments in a finished reply are still an error; a refusal carries its category', async t => {
  const { endpoint } = await withClaude(t, (body, res, n) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('message_start', { message: { usage: { input_tokens: 10 } } }));
    if (n === 1) {
      res.write(sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file', input: {} } }));
      res.write(sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"filepath":' } }));
      res.write(sse('content_block_stop', { index: 0 }));
      res.write(sse('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }));
    } else {
      res.write(sse('message_delta', { delta: { stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }, usage: { output_tokens: 0 } }));
    }
    res.end(sse('message_stop', {}));
  });
  const first = await ask('claude-opus-4-8', endpoint);
  assert.ok(first.some(c => c.type === 'stream_error' && /malformed native tool arguments for read_file/.test(c.message)));
  const second = await ask('claude-opus-4-8', endpoint);
  assert.ok(second.some(c => c.type === 'finish' && c.reason === 'refusal' && c.detail === 'cyber'));
});
