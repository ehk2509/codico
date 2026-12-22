// v8 copy of the hidden tests of native-clarify-invalid-calls (tests/nativeTools.test.js at 8fd3d654).
// One check is corrected. The request asks that a rejected call show the arguments it received "as JSON";
// the historical test accepted only compact JSON ({"path":"a.ts"}) and rejected the same JSON indented.
// Any JSON spacing now passes. Everything else is the historical test unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');

test('native clarify calls become the <clarify> block the chat panel renders', () => {
  const { nativeClarifyBlock } = require('../out/nativeTools.js');
  const block = nativeClarifyBlock({
    name: 'clarify',
    arguments: { question: 'Which stack\nshould I use?', type: 'single', options: ['React', { label: 'Vue' }, ''] },
  });
  assert.equal(block, [
    '<clarify>',
    'question: Which stack should I use?',
    'type: single',
    'options:',
    '- React',
    '- Vue',
    'free_input: false',
    '</clarify>',
  ].join('\n'));

  // No options: free-text answer
  assert.match(nativeClarifyBlock({ name: 'clarify', arguments: { question: 'Name?' } }), /free_input: true/);
  // Not clarify, or no question: not converted
  assert.equal(nativeClarifyBlock({ name: 'read_file', arguments: { question: 'x' } }), null);
  assert.equal(nativeClarifyBlock({ name: 'clarify', arguments: {} }), null);
});

test('unknown tools and invalid arguments produce a corrective tool result', () => {
  const { invalidNativeCallResult } = require('../out/nativeTools.js');
  const unknown = invalidNativeCallResult({ name: 'ask_user', arguments: {} });
  assert.match(unknown, /no tool named "ask_user"/);
  assert.match(unknown, /read_file/);
  assert.match(unknown, /<clarify> block/);

  const invalid = invalidNativeCallResult({ name: 'read_file', arguments: { path: 'a.ts' } });
  assert.match(invalid, /missing or invalid arguments/);
  assert.match(invalid, /Required: filepath/);
  // v8: the arguments received, as JSON with any spacing (v7: only {"path":"a.ts"})
  assert.match(invalid, /"path"\s*:\s*"a\.ts"/);
});
