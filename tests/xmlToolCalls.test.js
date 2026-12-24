const test = require('node:test');
const assert = require('node:assert/strict');

const { scanXmlToolCalls, partialXmlOpenerLength } = require('../out/xmlToolCalls.js');
const { nativeToolCallToToolCall } = require('../out/nativeTools.js');

// As Qwen3 30B A3B wrote it on Ollama, in Codico's text tool format
const QWEN = 'Checking the blast radius across `src/`.\n\n<tool_call>\n<function=search_files>\n<parameter=pattern>\ntoLocaleString|Intl\\.\n</parameter>\n<parameter=glob>\n**/src/**/*.ts\n</parameter>\n<parameter=regex>\ntrue\n</parameter>\n</function>\n</tool_call>\n';

test('a Qwen XML tool call is read as the call it stands for, typed by the tool schema', () => {
  const scan = scanXmlToolCalls(QWEN);
  assert.equal(scan.unclosedStart, -1);
  assert.equal(scan.calls.length, 1);
  const [{ start, end, call }] = scan.calls;
  assert.equal(QWEN.slice(start, start + 11), '<tool_call>');
  assert.equal(QWEN.slice(end - 12, end), '</tool_call>');
  assert.deepEqual(call, { name: 'search_files', arguments: { pattern: 'toLocaleString|Intl\\.', glob: '**/src/**/*.ts', regex: true } });
  assert.deepEqual(nativeToolCallToToolCall(call), { type: 'search_files', pattern: 'toLocaleString|Intl\\.', glob: '**/src/**/*.ts', isRegex: true });
});

test('several calls, a bare <function=…> block, and values that keep their inner lines', () => {
  const text = '<function=read_file>\n<parameter=filepath>\nsrc/a.ts\n</parameter>\n<parameter=start_line>\n10\n</parameter>\n</function>\n' +
    'then\n<tool_call>\n<function=write_file>\n<parameter=filepath>\nb.py\n</parameter>\n<parameter=content>\ndef f():\n    return 1\n</parameter>\n</function>\n</tool_call>';
  const calls = scanXmlToolCalls(text).calls.map(c => c.call);
  assert.deepEqual(calls, [
    { name: 'read_file', arguments: { filepath: 'src/a.ts', start_line: 10 } },
    { name: 'write_file', arguments: { filepath: 'b.py', content: 'def f():\n    return 1' } },
  ]);
});

test('the JSON form inside <tool_call> is read too', () => {
  const scan = scanXmlToolCalls('<tool_call>\n{"name": "run_terminal", "arguments": {"command": "npm test"}}\n</tool_call>');
  assert.deepEqual(scan.calls[0].call, { name: 'run_terminal', arguments: { command: 'npm test' } });
});

test('a call still streaming is unclosed; at the end of the stream it is taken as it is', () => {
  const partial = 'Reading it.\n<tool_call>\n<function=read_file>\n<parameter=filepath>\nsrc/a.ts\n</parameter>\n';
  assert.deepEqual(scanXmlToolCalls(partial), { calls: [], unclosedStart: partial.indexOf('<tool_call>') });
  assert.deepEqual(scanXmlToolCalls(partial, 0, true).calls[0].call, { name: 'read_file', arguments: { filepath: 'src/a.ts' } });
});

// As Claude wrote it through the Claude Code provider, which runs it without native tools (2026-12-23, codico 0.19.0)
const CLAUDE = "I'll look at the project first to understand what it is.\n\n<invoke name=\"list_directory\">\n<parameter name=\"dirpath\">.</parameter>\n</invoke>\n" +
  '<invoke name="find_files">\n<parameter name="pattern">package.json</parameter>\n</invoke>\n<invoke name="list_directory">\n</invoke>\n';

test("Claude's invoke elements are read as the calls they stand for, typed by the tool schema", () => {
  const scan = scanXmlToolCalls(CLAUDE);
  assert.equal(scan.unclosedStart, -1);
  assert.deepEqual(scan.calls.map(c => c.call), [
    { name: 'list_directory', arguments: { dirpath: '.' } },
    { name: 'find_files', arguments: { pattern: 'package.json' } },
    { name: 'list_directory', arguments: {} },
  ]);
  assert.equal(CLAUDE.slice(scan.calls[0].start, scan.calls[0].start + 7), '<invoke');
  assert.equal(CLAUDE.slice(scan.calls[2].end - 9, scan.calls[2].end), '</invoke>');
  const tool = nativeToolCallToToolCall(scan.calls[1].call);
  assert.deepEqual([tool.type, tool.pattern], ['find_files', 'package.json']);
  // Values typed by the schema, and a file's lines kept
  const typed = scanXmlToolCalls('<invoke name="read_file">\n<parameter name="filepath">src/a.ts</parameter>\n<parameter name="start_line">10</parameter>\n</invoke>\n' +
    '<invoke name="write_file">\n<parameter name="filepath">b.py</parameter>\n<parameter name="content">def f():\n    return 1\n</parameter>\n</invoke>');
  assert.deepEqual(typed.calls.map(c => c.call), [
    { name: 'read_file', arguments: { filepath: 'src/a.ts', start_line: 10 } },
    { name: 'write_file', arguments: { filepath: 'b.py', content: 'def f():\n    return 1' } },
  ]);
});

test("Claude's calls inside a function_calls element, tags with a namespace prefix: the element's tags belong to the calls", () => {
  const text = 'Looking.\n<function_calls>\n<x:invoke name="read_file">\n<x:parameter name="filepath">a.txt</x:parameter>\n</x:invoke>\n' +
    "<x:invoke name='search_files'>\n<x:parameter name='pattern'>TODO</x:parameter>\n</x:invoke>\n</function_calls>\nDone?";
  const scan = scanXmlToolCalls(text);
  assert.deepEqual(scan.calls.map(c => c.call), [
    { name: 'read_file', arguments: { filepath: 'a.txt' } },
    { name: 'search_files', arguments: { pattern: 'TODO' } },
  ]);
  const shown = scan.calls.reduceRight((rest, c) => rest.slice(0, c.start) + rest.slice(c.end), text);
  assert.equal(shown.replace(/\s+/g, ' ').trim(), 'Looking. Done?');
});

test('a Claude call still streaming is unclosed; at the end of the stream it is taken as it is; one in a sentence is not a call', () => {
  const partial = 'Reading.\n<invoke name="read_file">\n<parameter name="filepath">src/a.ts';
  assert.deepEqual(scanXmlToolCalls(partial), { calls: [], unclosedStart: partial.indexOf('<invoke') });
  assert.deepEqual(scanXmlToolCalls(partial, 0, true).calls[0].call, { name: 'read_file', arguments: { filepath: 'src/a.ts' } });
  assert.deepEqual(scanXmlToolCalls('Claude writes <invoke name="read_file"> elements.'), { calls: [], unclosedStart: -1 });
  assert.equal(partialXmlOpenerLength('text\n<inv'), 4);
  assert.equal(partialXmlOpenerLength('text\n<function_c'), 11);
});

test('a tag mentioned in a sentence is not a call', () => {
  assert.deepEqual(scanXmlToolCalls('Qwen writes `<tool_call>` blocks, and <function=x> inline.'), { calls: [], unclosedStart: -1 });
});

test('the start of a line that may become an opening tag is held back from display', () => {
  assert.equal(partialXmlOpenerLength('text\n<tool_c'), 7);
  assert.equal(partialXmlOpenerLength('text\n<functi'), 7);
  assert.equal(partialXmlOpenerLength('text\n<'), 1);
  assert.equal(partialXmlOpenerLength('a < b'), 0);
  assert.equal(partialXmlOpenerLength('text\n<div'), 0);
});

test('a reply being streamed is shown up to what may still become a call, and language fences show as they come', () => {
  const { streamedDisplayLimit } = require('../out/xmlToolCalls.js');
  const shown = (text, from = 0) => text.slice(0, streamedDisplayLimit(text, from).limit);
  assert.equal(shown('Plain prose.'), 'Plain prose.');
  // One or two trailing backticks may start a fence; a code span closed on the same line does not hold anything back
  assert.equal(shown('Next ``'), 'Next ');
  assert.equal(shown('Run `npm test` now'), 'Run `npm test` now');
  // A fence whose name may still be a tool's is held back; a language fence is shown at once
  assert.equal(shown('Reading.\n```'), 'Reading.\n');
  assert.equal(shown('Reading.\n```rea'), 'Reading.\n');
  assert.equal(shown('Example:\n```bash\nnpm test'), 'Example:\n```bash\nnpm test');
  // The body of a tool fence still being written is never shown, and its start is reported
  const writing = 'Writing it.\n```write_file\nfilepath: a.txt\ncontent:\nhel';
  assert.deepEqual(streamedDisplayLimit(writing, 0), { limit: 'Writing it.\n'.length, openFence: 'Writing it.\n'.length });
  // Nor a written call still open (Claude's form), counted from where the calls were dispatched up to
  const open = 'Done one.\n<invoke name="read_file">\n<parameter name="filepath">a.ts';
  assert.equal(shown(open), 'Done one.\n');
  const call = '<invoke name="read_file">\n<parameter name="filepath">a.ts</parameter>\n</invoke>\n';
  assert.equal(shown(call + 'Then the answer', call.length), call + 'Then the answer');
  assert.equal(shown(call + 'Then\n<invoke name="read_file">', call.length), call + 'Then\n');
});
