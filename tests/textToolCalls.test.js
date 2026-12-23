const test = require('node:test');
const assert = require('node:assert/strict');

const { writtenToolCalls, openWrittenCallStart, partialCallOpenerLength } = require('../out/xmlToolCalls.js');
const { pythonCalls, callsFromJson } = require('../out/textToolCalls.js');

/** The calls read from a reply, as the tools they run: type and the arguments that matter. */
const read = text => writtenToolCalls(text, 0, true).map(({ tool }) => typeof tool === 'string' ? tool
  : Object.fromEntries(Object.entries(tool).filter(([key, value]) => value !== undefined && ['type', 'filepath', 'pattern', 'dirpath', 'command', 'startLine'].includes(key))));
const READ_A = { type: 'read_file', filepath: 'a.ts' };

// Each family's own way of writing a call, as it falls back to text without native tools
const FORMS = {
  'Codico (fence)': 'Reading it.\n```read_file\nfilepath: a.ts\n```\n',
  'Qwen3-Coder (XML)': '<tool_call>\n<function=read_file>\n<parameter=filepath>\na.ts\n</parameter>\n</function>\n</tool_call>',
  'Qwen 2.5, Hermes (JSON in tool_call)': '<tool_call>\n{"name": "read_file", "arguments": {"filepath": "a.ts"}}\n</tool_call>',
  'Claude (invoke)': '<invoke name="read_file">\n<parameter name="filepath">a.ts</parameter>\n</invoke>',
  'Claude (in function_calls, prefixed)': '<function_calls>\n<x:invoke name="read_file">\n<x:parameter name="filepath">a.ts</x:parameter>\n</x:invoke>\n</function_calls>',
  'GLM (arg_key, arg_value)': '<tool_call>read_file\n<arg_key>filepath</arg_key>\n<arg_value>a.ts</arg_value>\n</tool_call>',
  'Llama 3.1 (function=, JSON)': '<function=read_file>{"filepath": "a.ts"}</function>',
  'Llama 3.x (bare JSON, parameters)': '{"name": "read_file", "parameters": {"filepath": "a.ts"}}',
  'Llama 3.1 (python_tag)': '<|python_tag|>{"name": "read_file", "parameters": {"filepath": "a.ts"}}',
  'Mistral (TOOL_CALLS, list)': '[TOOL_CALLS] [{"name": "read_file", "arguments": {"filepath": "a.ts"}}]',
  'Mistral (TOOL_CALLS, ARGS)': '[TOOL_CALLS]read_file[ARGS]{"filepath": "a.ts"}',
  'DeepSeek V3': '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n```json\n{"filepath": "a.ts"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
  'DeepSeek V3.1': '<｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{"filepath": "a.ts"}<｜tool▁call▁end｜>',
  'gpt-oss (harmony)': '<|start|>assistant<|channel|>commentary to=functions.read_file <|constrain|>json<|message|>{"filepath":"a.ts"}<|call|>',
  'OpenAI (function object)': '{"type": "function", "function": {"name": "read_file", "arguments": "{\\"filepath\\": \\"a.ts\\"}"}}',
  'JSON in a fence': '```json\n{"name": "read_file", "arguments": {"filepath": "a.ts"}}\n```',
  'Glaive (functioncall)': '<functioncall> {"name": "read_file", "arguments": "{\\"filepath\\": \\"a.ts\\"}"}',
  'ReAct': 'Thought: I should read it.\nAction: read_file\nAction Input: {"filepath": "a.ts"}',
  'Gemma (tool_code)': '```tool_code\nprint(default_api.read_file(filepath="a.ts"))\n```',
  'Python call on its line': 'read_file(filepath="a.ts")',
  'Python call, positional': "read_file('a.ts')",
};

test('a call is read in the form each model family writes it', () => {
  for (const [family, text] of Object.entries(FORMS)) {
    assert.deepEqual(read(text), [READ_A], family);
  }
});

test('several calls in one reply, in the order written, whatever their form', () => {
  assert.deepEqual(read('[read_file(filepath="a.ts"), search_files(pattern="TODO")]'), [READ_A, { type: 'search_files', pattern: 'TODO' }]);
  assert.deepEqual(read('[TOOL_CALLS] [{"name": "read_file", "arguments": {"filepath": "a.ts"}}, {"name": "list_directory", "arguments": {"dirpath": "src"}}]'),
    [READ_A, { type: 'list_directory', dirpath: 'src' }]);
  assert.deepEqual(read('Looking.\n<invoke name="read_file">\n<parameter name="filepath">a.ts</parameter>\n</invoke>\nThen:\n{"name": "list_directory", "arguments": {"dirpath": "."}}'),
    [READ_A, { type: 'list_directory', dirpath: '.' }]);
  assert.deepEqual(read('{"tool_calls": [{"type": "function", "function": {"name": "run_terminal", "arguments": {"command": "npm test"}}}]}'), [{ type: 'run_terminal', command: 'npm test' }]);
});

test('nothing else is taken for a call: data, prose, code, and calls of tools Codico does not have', () => {
  for (const text of [
    '{"name": "my-app", "version": "1.0.0"}',
    '{"name": "read_file", "description": "Reads a file", "parameters": {}}',
    'Use read_file(filepath) to read a file, then search_files(pattern).',
    '```python\ncontent = read_file("a.ts")\nprint(content)\n```',
    '```js\nconst call = { name: "read_file" };\n```',
    'Mistral writes [TOOL_CALLS] before its calls, DeepSeek <｜tool▁call▁begin｜> tokens.',
    'Action: think harder\nAction Input: {"x": 1}',
    'fetch_weather(city="Paris")',
    '- read_file(filepath="a.ts") reads it',
  ]) {
    assert.deepEqual(read(text), [], text);
  }
});

test("JSON or a tag inside a call's content is part of it: a file written with a call in it is one call", () => {
  const text = '```write_file\nfilepath: example.json\ncontent:\n{"name": "read_file", "arguments": {"filepath": "a.ts"}}\n```';
  const calls = read(text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'write_file');
});

test('a call still being written is open: nothing after its start is a call until it ends; at the end of the stream it is read', () => {
  for (const [family, text] of Object.entries(FORMS)) {
    const cut = text.slice(0, text.indexOf('a.ts'));
    assert.deepEqual(writtenToolCalls(cut, 0, false).map(c => c.tool), [], family);
  }
  const open = 'Looking.\n<tool_call>\n{"name": "read_file", "argum';
  assert.equal(openWrittenCallStart(open), open.indexOf('<tool_call>'));
  const json = 'Reading.\n{"name": "read_file", "arguments": {"filep';
  assert.equal(openWrittenCallStart(json), json.indexOf('{'));
  // JSON that does not start like a call is shown as it comes
  assert.equal(openWrittenCallStart('Here is the config:\n{"port": 80, "ho'), -1);
});

test('a line still being written is held back from display only while it may become a call', () => {
  for (const line of ['<tool_c', '<inv', '[TOOL_', '<｜tool', '<|python', 'Action', '```', '{"na', '[{', 'rea', 'read_file(filepath="a']) {
    assert.equal(partialCallOpenerLength('Text.\n' + line), line.length, line);
  }
  for (const line of ['Reading the file', 'Hello', 'a < b', 'readme files are', 'zzz']) {
    assert.equal(partialCallOpenerLength('Text.\n' + line), 0, line);
  }
});

test('the parts: Python values and calls, JSON call objects', () => {
  assert.deepEqual(pythonCalls('read_file(filepath="a.ts", start_line=10, end_line=20)'), [{ name: 'read_file', arguments: { filepath: 'a.ts', start_line: 10, end_line: 20 } }]);
  assert.deepEqual(pythonCalls("search_files(pattern='a\\'b', glob=None, regex=True)"), [{ name: 'search_files', arguments: { pattern: "a'b", glob: null, regex: true } }]);
  assert.deepEqual(pythonCalls('update_todo(items=[{"status": "done", "text": "x"}])'), [{ name: 'update_todo', arguments: { items: [{ status: 'done', text: 'x' }] } }]);
  assert.equal(pythonCalls('read_file(filepath="a.ts") + 1'), null);
  assert.equal(pythonCalls('unknown_tool(x=1)'), null);
  assert.deepEqual(callsFromJson({ name: 'functions.read_file', arguments: { filepath: 'a.ts' } }), [{ name: 'read_file', arguments: { filepath: 'a.ts' } }]);
  assert.equal(callsFromJson({ name: 'read_file', arguments: [] }), null);
  assert.equal(callsFromJson([]), null);
});
