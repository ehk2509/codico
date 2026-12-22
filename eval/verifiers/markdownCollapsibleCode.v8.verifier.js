// v8 copy of the hidden test of markdown-collapsible-code (tests/markdown.test.js at 9b955153).
// One check is corrected. The request says the header shows `js · 30 lines` "followed by" a
// `<button class="code-toggle"`; the historical test required the button directly after the label's
// </span>, and rejected a toggle placed with the header's other buttons. The toggle may now come anywhere
// after the label in the header, before the code itself. Everything else is the historical test unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMd } = require('../media/markdown.js');

test('long code blocks start collapsed with a toggle; short ones do not', () => {
  const long = renderMd('```js\n' + Array.from({ length: 30 }, (_, i) => `line${i}`).join('\n') + '\n```');
  assert.match(long, /class="code-wrap collapsible collapsed"/);
  // v8: the toggle after the label, in the header (before <pre>); v7: directly after </span>
  assert.match(long, /js · 30 lines<\/span>(?:(?!<pre)[\s\S])*<button class="code-toggle"/);
  assert.match(long, /line29/, 'the whole code is still there');
  assert.doesNotMatch(long, /<script/, 'no inline script (the panel handles the toggle)');
  const short = renderMd('```js\nx = 1\n```');
  assert.match(short, /class="code-wrap">/);
  assert.match(short, /js · 1 line<\/span>/);
  assert.doesNotMatch(short, /code-toggle/);
});
