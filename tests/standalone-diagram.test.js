'use strict';
// Mermaid diagrams in an answer, drawn in the terminal: flowcharts (top to bottom, left to right) and
// sequence diagrams. What cannot be drawn, or would not fit, stays as its code.
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../dist/standalone.js');

const p = m.painter(false);
const draw = (source, width = 100) => m.renderDiagram(source, width, p);

test('a flowchart is read: its nodes, their shapes and words, and its edges with theirs', () => {
  const chart = m.parseFlowchart([
    'flowchart TD',
    '  %% a comment',
    '  A["Start here"] --> B{Valid?}',
    '  B -->|yes| C(Save) --> D[(Database)]',
    '  B -- no --> E[Show the error<br>to the user]',
    '  C & E --> F',
    '  classDef hot fill:#f00',
    '  style F stroke:#333',
  ].join('\n'));
  assert.equal(chart.direction, 'TD');
  assert.deepEqual([...chart.nodes.values()].map(node => [node.id, node.lines.join('/'), node.shape]),
    [['A', 'Start here', 'box'], ['B', 'Valid?', 'decision'], ['C', 'Save', 'round'], ['D', 'Database', 'box'], ['E', 'Show the error/to the user', 'box'], ['F', 'F', 'box']]);
  assert.deepEqual(chart.edges.map(edge => `${edge.from}>${edge.to}${edge.label ? ':' + edge.label : ''}`), ['A>B', 'B>C:yes', 'C>D', 'B>E:no', 'C>F', 'E>F']);
  assert.equal(m.parseFlowchart('graph LR\n a --> b').direction, 'LR');
  assert.equal(m.parseFlowchart('pie title Pets\n "Dogs" : 3'), undefined);
  assert.equal(m.parseFlowchart('graph TD\n --> nothing'), undefined);
});

test('a chain is drawn top to bottom, each step under the one before, on one line', () => {
  assert.deepEqual(draw('graph TD\n  A[Read] --> B[Parse] --> C[Write]'), [
    '┌──────┐',
    '│ Read │',
    '└───┬──┘',
    '    │',
    '    │',
    '    ▼',
    '┌───────┐',
    '│ Parse │',
    '└───┬───┘',
    '    │',
    '    │',
    '    ▼',
    '┌───────┐',
    '│ Write │',
    '└───────┘',
  ]);
  assert.deepEqual(draw('graph LR\n  A[Read] --> B[Parse] --> C[W]'), [
    '┌──────┐      ┌───────┐      ┌───┐',
    '│ Read ├─────▶│ Parse ├─────▶│ W │',
    '└──────┘      └───────┘      └───┘',
  ]);
});

test('a node with several children and a node with several parents meet them on one line', () => {
  const rows = draw('flowchart TD\n  A[Plan] --> B[One]\n  A --> C[Two]\n  A --> D[Three]\n  B --> E[Merge]\n  C --> E\n  D --> E');
  const text = rows.join('\n');
  assert.equal(rows.filter(row => row.includes('▼')).length, 2, 'one row of arrows into the children, one into the merge');
  assert.equal((rows.find(row => row.includes('▼') && row.includes('▼', row.indexOf('▼') + 1)).match(/▼/g) ?? []).length, 3);
  // One line from the parent to its three children, and one from them to the merge.
  assert.ok(rows.some(row => /┌─+[┬┴]+─+┐/.test(row) && row.includes('┴')), 'the parent joins the line to its children');
  assert.ok(rows.some(row => /└─+[┬┴]+─+┘/.test(row) && row.includes('┬')), 'the children join the line to the merge');
  for (const word of ['Plan', 'One', 'Two', 'Three', 'Merge']) { assert.ok(text.includes(`│ ${word} │`), word); }
});

test('left to right: arrows go right, with their words, and a decision is marked', () => {
  const rows = draw('graph LR\n  req[Request] --> auth{Signed in?}\n  auth -->|yes| api[API]\n  auth -->|no| login(Login)');
  const text = rows.join('\n');
  assert.match(text, /│ Request ├─+▶│ ◇ Signed in\? ├/);
  assert.match(text, / yes ─*▶│ API │/);
  assert.match(text, / no ─*▶│ Login │/);
  assert.match(text, /╭─+╮/, 'a round node has round corners');
});

test('a loop back is named under the diagram, and an edge that skips a layer passes by it', () => {
  const rows = draw('graph TD\n  A[Start] --> B[Work]\n  B --> C[Check]\n  C -->|again| A\n  A --> C');
  assert.equal(rows.at(-1), '  ↺ Check → Start (again)');
  const lines = rows.slice(0, -1);
  // Start → Check goes down beside Work, and meets Work's line above Check.
  const work = lines.findIndex(row => row.includes('│ Work │'));
  assert.match(lines[work], /│ Work │\s+│/);
  assert.ok(lines.some(row => /└─┬─+┘/.test(row)));
});

test('a sequence diagram: who is in it, what passes between them, notes, loops and numbers', () => {
  const rows = draw([
    'sequenceDiagram',
    '  autonumber',
    '  participant U as User',
    '  participant C as Codico',
    '  U->>C: fix the test',
    '  C-->>U: done',
    '  C->>C: run npm test',
    '  Note over C: asks first',
    '  loop until green',
    '  C->>U: progress',
    '  end',
  ].join('\n'));
  const text = rows.join('\n');
  assert.match(rows[1], /^│ User │\s+│ Codico │$/);
  assert.match(text, /1\. fix the test\s+│\n\s*│─+▶│/);
  assert.match(text, /2\. done\s+│\n\s*│◀╌+│/, 'a reply is dashed');
  assert.match(text, /3\. run npm test\n\s*│\s+├──┐\n\s*│\s+│◀─┘/, 'a call to itself comes back');
  assert.match(text, /│ asks first │/);
  assert.match(text, /\[loop\] until green/);
  assert.match(text, /\[end\]/);
  assert.equal(m.parseSequence('sequenceDiagram\n  this is not a message'), undefined);
});

test('what cannot be drawn, or would not fit, is left as code', () => {
  assert.equal(draw('pie title Pets\n "Dogs" : 386'), undefined);
  assert.equal(draw('graph TD\n  A --> B', 4), undefined);
  const wide = 'graph TD\n  A --> B & C & D & E & F & G & H & I & J & K & L & M';
  assert.ok(draw(wide, 200));
  assert.ok(draw(wide, 60), 'too wide top to bottom: left to right');
  assert.equal(draw('sequenceDiagram\n  A->>B: ' + 'word '.repeat(40), 60), undefined);
});

test('an answer draws its mermaid block when the block ends, and shows the code of one it cannot draw', () => {
  const render = (text, width = 80) => {
    let out = '';
    const markdown = new m.MarkdownStream(p, () => width, piece => { out += piece; }, new Set());
    // As a model streams it: a few characters at a time.
    for (let i = 0; i < text.length; i += 7) { markdown.push(text.slice(i, i + 7)); }
    markdown.end();
    return out;
  };
  const drawn = render('The flow:\n\n```mermaid\ngraph TD\n  A[Ask] --> B[Answer]\n```\n\nThat is all.');
  assert.match(drawn, /^The flow:\n\n  ╭─ diagram \n\s+┌─────┐\n\s+│ Ask │\n/);
  assert.match(drawn, /│ Answer │\n  └────────┘\n  ╰─\n\nThat is all\.\n$/);
  assert.doesNotMatch(drawn, /graph TD/);
  const code = render('```mermaid\npie title Pets\n  "Dogs" : 386\n```');
  const bar = m.SYMBOLS.bar;
  assert.ok(code.endsWith(`╭─ mermaid \n  ${bar} pie title Pets\n  ${bar}   "Dogs" : 386\n  ╰─\n`), code);
  // A block the answer never closed is drawn at its end.
  assert.match(render('```mermaid\ngraph LR\n  A --> B'), /│ A ├─+▶│ B │/);
});
