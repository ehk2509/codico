'use strict';
// Local models that suit the computer: what it has (graphics cards and their memory, Apple's shared
// memory), which models run on it and how, a speed test against the local server, and the first-run
// setup that offers them.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const m = require('../dist/standalone.js');

const GB = 1024 ** 3;
const p = m.painter(false);

/** A computer described by what its tools answer and its files hold. */
function probe({ runs = {}, files = {}, folders = {} }) {
  return {
    run: async (file, args) => runs[[file, ...args].join(' ')] ?? runs[file],
    read: file => files[file],
    list: folder => folders[folder] ?? [],
  };
}
const machine = (memory, gpus) => ({ platform: 'linux', arch: 'x64', cpu: 'CPU', cores: 8, memory: memory * GB, gpus });

test('graphics cards are found: NVIDIA with its memory, AMD and Intel through Linux, Apple and Windows ones', async () => {
  const linux = await m.detectHardware(probe({
    runs: { 'nvidia-smi': 'NVIDIA GeForce RTX 4070, 12282\n' },
    folders: { '/sys/class/drm': ['card0', 'card1', 'card1-DP-1', 'renderD128', 'card2'] },
    files: {
      '/sys/class/drm/card0/device/vendor': '0x8086\n',
      '/sys/class/drm/card1/device/vendor': '0x1002\n', '/sys/class/drm/card1/device/mem_info_vram_total': String(16 * GB), '/sys/class/drm/card1/device/product_name': 'Radeon RX 7800 XT',
      '/sys/class/drm/card2/device/vendor': '0x10de\n',
    },
  }), 'linux', 'x64');
  assert.deepEqual(linux.gpus, [
    { name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', memory: 12282 * 1024 ** 2, shared: false },
    { name: 'Intel graphics', vendor: 'intel', memory: undefined, shared: true },
    { name: 'Radeon RX 7800 XT', vendor: 'amd', memory: 16 * GB, shared: false },
  ], 'the NVIDIA card is named once, by its driver');
  const apple = await m.detectHardware(probe({ runs: { 'sysctl -n machdep.cpu.brand_string': 'Apple M3 Pro\n' } }), 'darwin', 'arm64');
  assert.deepEqual(apple.gpus, [{ name: 'Apple M3 Pro', vendor: 'apple', shared: true }]);
  const windows = await m.detectHardware(probe({ runs: { powershell: JSON.stringify([{ Name: 'Intel(R) UHD Graphics', AdapterRAM: 1073741824 }, { Name: 'AMD Radeon RX 6600', AdapterRAM: 4293918720 }]) } }), 'win32', 'x64');
  assert.deepEqual(windows.gpus.map(gpu => [gpu.vendor, gpu.memory, gpu.shared]), [['intel', undefined, true], ['amd', undefined, false]], 'AdapterRAM stops at 4 GB: more is not known');
  const nothing = await m.detectHardware(probe({}), 'linux', 'x64');
  assert.deepEqual(nothing.gpus, []);
  assert.match(m.describeHardware({ ...nothing, memory: 15.4 * GB, cores: 16 }), /^15 GB of memory · 16 processor cores · no graphics card found$/);
});

test('a model runs on the graphics card when its memory holds it, else on the processor, else not at all', () => {
  const model = name => m.LOCAL_MODELS.find(item => item.name === name);
  const gaming = machine(32, [{ name: 'RTX 4070', vendor: 'nvidia', memory: 12 * GB, shared: false }]);
  assert.equal(m.fitOf(model('qwen2.5-coder:7b'), gaming), 'gpu');
  assert.equal(m.fitOf(model('qwen2.5-coder:14b'), gaming), 'gpu');
  assert.equal(m.fitOf(model('qwen3-coder:30b'), gaming), 'cpu');
  assert.equal(m.fitOf(model('qwen2.5-coder:32b'), machine(16, [])), 'no');
  // Apple: most of the memory is the graphics card's too.
  assert.equal(m.graphicsMemory(machine(32, [{ name: 'M3', vendor: 'apple', shared: true }])), 32 * 0.7 * GB);
  assert.equal(m.graphicsMemory(machine(16, [{ name: 'Intel', vendor: 'intel', shared: true }])), 0);
});

test('the model to start with: the best on the graphics card, else a mixture of experts, else a small one', () => {
  const best = hardware => m.recommendModels(hardware).find(item => item.best)?.model.name;
  assert.equal(best(machine(64, [{ name: 'RTX 4090', vendor: 'nvidia', memory: 24 * GB, shared: false }])), 'qwen3-coder:30b');
  assert.equal(best(machine(32, [{ name: 'RTX 4070', vendor: 'nvidia', memory: 12 * GB, shared: false }])), 'qwen2.5-coder:14b');
  assert.equal(best(machine(8, [{ name: 'GTX 1060', vendor: 'nvidia', memory: 6 * GB, shared: false }])), 'qwen2.5-coder:3b');
  assert.equal(best(machine(36, [{ name: 'M3 Pro', vendor: 'apple', shared: true }])), 'qwen3-coder:30b');
  assert.equal(best(machine(24, [{ name: 'M4', vendor: 'apple', shared: true }])), 'qwen2.5-coder:14b');
  assert.equal(best(machine(32, [])), 'qwen3-coder:30b', 'on a processor, a mixture of experts is quick enough');
  assert.equal(best(machine(16, [{ name: 'Intel', vendor: 'intel', shared: true }])), 'qwen2.5-coder:7b');
  assert.equal(best(machine(4, [])), 'qwen2.5-coder:1.5b');
  assert.equal(best(machine(2, [])), undefined);
  // Dense models over 8 GB are left out on a processor: too slow to work with.
  assert.ok(!m.recommendModels(machine(24, [])).some(item => item.model.name === 'qwen2.5-coder:14b' && item.fit !== 'no'));
});

/** A local server for the tests: Ollama's API, or an OpenAI-compatible one. */
async function server(t, kind, seen = []) {
  const box = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push([request.method, request.url, body ? JSON.parse(body) : undefined]);
      const json = value => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
      if (kind === 'ollama') {
        if (request.url === '/api/tags') { return json({ models: [{ name: 'qwen2.5-coder:7b', size: 4.7e9 }] }); }
        if (request.url === '/api/ps') { return json({ models: [{ name: 'qwen2.5-coder:7b', size: 6e9, size_vram: 4.5e9 }] }); }
        if (request.url === '/api/generate') { return json(JSON.parse(body).prompt ? { done: true, prompt_eval_count: 400, prompt_eval_duration: 0.5e9, eval_count: 160, eval_duration: 4e9 } : { done: true }); }
        if (request.url === '/api/chat') { return json({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { filepath: 'package.json' } } }] } }); }
      } else {
        if (request.url === '/api/tags') { response.statusCode = 404; return response.end('{}'); }
        if (request.url === '/v1/chat/completions') {
          response.setHeader('content-type', 'text/event-stream');
          const send = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
          let i = 0;
          const tick = () => {
            if (i < 10) { send({ choices: [{ delta: { content: 'word ' } }] }); i++; setTimeout(tick, 20); return; }
            send({ choices: [], usage: { completion_tokens: 10 } });
            response.end('data: [DONE]\n\n');
          };
          setTimeout(tick, 60);
          return;
        }
      }
      response.statusCode = 404;
      response.end('{}');
    });
  });
  await new Promise(resolve => box.listen(0, '127.0.0.1', resolve));
  t.after(() => box.close());
  return `http://127.0.0.1:${box.address().port}`;
}

test('a speed test with Ollama: loading, how much is on the graphics card, reading, writing and tool calls', async t => {
  const seen = [];
  const base = await server(t, 'ollama', seen);
  const result = await m.measureLocal(base, 'qwen2.5-coder:7b');
  assert.equal(result.server, 'ollama');
  assert.equal(result.onGraphics, 0.75);
  assert.equal(result.promptPerSecond, 800);
  assert.equal(result.outputPerSecond, 40);
  assert.equal(result.tools, true);
  assert.ok(result.loadSeconds >= 0);
  const generate = seen.filter(([, url]) => url === '/api/generate').map(([, , body]) => body);
  assert.deepEqual([generate[0].prompt, generate[1].options], ['', { num_predict: 160, temperature: 0 }], 'loaded first, then measured');
  assert.deepEqual(m.speedVerdict(40), { text: 'fast enough to work with', good: true });
  assert.equal(m.speedVerdict(12).good, undefined);
  assert.equal(m.speedVerdict(3).good, false);
});

test('a speed test with another server: the first word, and the words after it', async t => {
  const base = await server(t, 'openai');
  const result = await m.measureLocal(base, 'local-model');
  assert.equal(result.server, 'openai');
  assert.ok(result.firstTokenSeconds > 0.04 && result.firstTokenSeconds < 2, String(result.firstTokenSeconds));
  // Ten words, nine after the first, twenty milliseconds apart: about fifty a second.
  assert.ok(result.outputPerSecond > 20 && result.outputPerSecond < 60, String(result.outputPerSecond));
});

test('codico local recommend: the computer, the models that run on it, the one to start with, and those too large', async t => {
  const base = await server(t, 'ollama');
  let text = '';
  const ctx = { cwd: process.cwd(), json: false, p, out: { write: chunk => { text += chunk; }, isTTY: false }, err: process.stderr, ollamaUrl: base, interactive: false };
  await m.recommendLocal(ctx, machine(16, [{ name: 'Intel graphics', vendor: 'intel', shared: true }]));
  assert.match(text, /^This computer: 16 GB of memory · 8 processor cores · Intel graphics \(shares the memory\)\n\n/);
  assert.match(text, /  ★ qwen2\.5-coder:7b\s+4\.7 GB  on the processor · slower  good at code, small  installed\n/);
  assert.match(text, /Too large for this computer: qwen3-coder:30b \(needs 23 GB\)/);
  assert.match(text, /Use the one marked ★: codico local use qwen2\.5-coder:7b · measure it here: codico local bench qwen2\.5-coder:7b\n$/);
});

test('the first-run setup offers the models that suit the computer, and downloads the one chosen', async t => {
  const seen = [];
  const box = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push(request.url);
      if (request.url === '/api/tags') { response.setHeader('content-type', 'application/json'); return response.end(JSON.stringify({ models: [] })); }
      if (request.url === '/api/pull') { response.end(JSON.stringify({ status: 'success' }) + '\n'); return; }
      response.statusCode = 404; response.end('{}');
    });
  });
  await new Promise(resolve => box.listen(0, '127.0.0.1', resolve));
  t.after(() => box.close());
  const base = `http://127.0.0.1:${box.address().port}`;
  const said = [];
  const asked = [];
  const ui = {
    p, say: text => said.push(text),
    pick: async options => {
      asked.push(options);
      return asked.length === 1 ? 'ollama' : options.choices[0].value;
    },
    ask: async () => undefined, secret: async () => undefined,
    context: url => ({ cwd: process.cwd(), json: false, p, out: { write: () => {}, isTTY: false }, err: process.stderr, ollamaUrl: url, interactive: false }),
    hardware: async () => machine(32, [{ name: 'RTX 4070', vendor: 'nvidia', memory: 12 * GB, shared: false }]),
  };
  const result = await m.setUpModel(ui, base);
  assert.deepEqual(result, { model: 'ollama/qwen2.5-coder:14b' });
  const offered = asked[1];
  assert.equal(offered.title, 'Ollama has no model yet. Which one should Codico download?');
  assert.deepEqual(offered.choices.slice(0, 3).map(choice => choice.label), ['★ qwen2.5-coder:14b', 'qwen3-coder:30b', 'gpt-oss:20b']);
  assert.match(offered.choices[0].hint, /^9 GB · on the graphics card, fast · good at code$/);
  assert.equal(offered.choices.at(-1).label, 'Another model…');
  assert.ok(said.some(text => /This computer: 32 GB of memory · 8 processor cores · RTX 4070 with 12 GB/.test(text)));
  assert.ok(seen.includes('/api/pull'));
});
