// v8 copy of the hidden test of tools-stream-closing-line (tests/toolParser.test.js at 463c7618).
// Two checks are corrected, both about a newline the request leaves open. It says `start` and `end` give the
// fence's span in the text, without saying whether the newline that ends the closing line belongs to it; and
// that `body` is the text between the fence lines, without saying whether the newline before the closing line
// belongs to it. The historical test accepted only the span and the body without them; with or without now
// pass. What the request does say (the body's text, the streaming rule that a fence counts once its closing
// line has ended, unclosedStart) is checked as before.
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
  // v8: a body may end with the newline before the closing line, or not (v7: not)
  assert.deepEqual(scan.fences.map(f => f.body.replace(/\n$/, '')), ['filepath: a', 'filepath: b']);
  // v8: the span may end before or after the newline that ends the closing line (v7: only before)
  const span = two.slice(scan.fences[0].start, scan.fences[0].end);
  assert.ok(['```read_file\nfilepath: a\n```', '```read_file\nfilepath: a\n```\n'].includes(span), `the first fence's span is ${JSON.stringify(span)}`);
});
