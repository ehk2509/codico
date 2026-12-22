// v8 copy of the hidden test of tools-stream-closing-line (tests/toolParser.test.js at 463c7618).
// One check is corrected. The request says `start` and `end` give the fence's span in the text, without
// saying whether the newline that ends the closing line belongs to it; the historical test accepted only
// the span without it. Both now pass. What the request does say (the bodies, the streaming rule that a
// fence counts once its closing line has ended, unclosedStart) is checked as before.
const test = require('node:test');
const assert = require('node:assert/strict');

test('scanner waits for a complete closing line while streaming', () => {
  const { scanToolFences } = require('../out/toolParser.js');
  const partial = '```run_terminal\ncommand: ls\n```';
  assert.equal(scanToolFences(partial, 0, false).fences.length, 0);
  assert.equal(scanToolFences(partial, 0, false).unclosedStart, 0);
  assert.equal(scanToolFences(partial + '\n', 0, false).fences.length, 1);
  assert.equal(scanToolFences(partial, 0, true).fences.length, 1);

  const two = '```read_file\nfilepath: a\n```\ntext\n```read_file\nfilepath: b\n```\n';
  const scan = scanToolFences(two);
  assert.deepEqual(scan.fences.map(f => f.body), ['filepath: a', 'filepath: b']);
  // v8: the span may end before or after the newline that ends the closing line (v7: only before)
  const span = two.slice(scan.fences[0].start, scan.fences[0].end);
  assert.ok(['```read_file\nfilepath: a\n```', '```read_file\nfilepath: a\n```\n'].includes(span), `the first fence's span is ${JSON.stringify(span)}`);
});
