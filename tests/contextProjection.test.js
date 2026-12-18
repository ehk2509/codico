const test = require('node:test');
const assert = require('node:assert/strict');

const { projectHistoryForModel } = require('../out/contextProjection.js');

test('older large tool results are compacted while newest target evidence stays verbatim', () => {
  const oldLarge = '[read_file: src/a.ts]\n' + 'x'.repeat(8000);
  const newestA = '[read_file: src/a.ts]\n' + 'a'.repeat(8000);
  const newestB = '[read_file: src/b.ts]\n' + 'b'.repeat(8000);
  const history = [
    { role: 'user', content: 'fix it' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'call_1', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: oldLarge, toolCallId: 'call_1', toolName: 'read_file' },
    { role: 'assistant', content: 'next' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'call_2', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: newestA, toolCallId: 'call_2', toolName: 'read_file' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'call_3', name: 'read_file', arguments: { filepath: 'src/b.ts' } }] },
    { role: 'tool', content: newestB, toolCallId: 'call_3', toolName: 'read_file' },
    { role: 'assistant', content: 'latest' },
  ];

  const result = projectHistoryForModel(history, {
    recentMessages: 2,
    largeResultChars: 6000,
    maxLargeResultChars: 8000,
    preserveNewestLargeResults: 1,
    preserveNewestTargetResults: 4,
    maxWorkingSetChars: 24000,
  });

  assert.equal(result.omittedMessages, 1);
  assert.equal(result.history[2].role, 'tool');
  assert.match(result.history[2].content, /prior read_file result compacted/i);
  assert.equal(result.history[5].content, newestA, 'newest evidence for src/a.ts stays verbatim');
  assert.equal(result.history[7].content, newestB, 'newest evidence for src/b.ts stays verbatim');
  assert.equal(history[2].content, oldLarge, 'canonical history remains lossless');
});

test('different read windows of the same file are distinct working-set targets', () => {
  const first = 'a'.repeat(7000);
  const second = 'b'.repeat(7000);
  const history = [
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'a', name: 'read_file', arguments: { filepath: 'src/a.ts', start_line: 1, end_line: 200 } }] },
    { role: 'tool', content: first, toolCallId: 'a', toolName: 'read_file' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'b', name: 'read_file', arguments: { filepath: 'src/a.ts', start_line: 201, end_line: 400 } }] },
    { role: 'tool', content: second, toolCallId: 'b', toolName: 'read_file' },
    { role: 'assistant', content: 'continue' },
  ];

  const result = projectHistoryForModel(history, {
    recentMessages: 2,
    largeResultChars: 6000,
    maxLargeResultChars: 7000,
    preserveNewestTargetResults: 4,
    maxWorkingSetChars: 20000,
  });

  assert.equal(result.history[1].content, first);
  assert.equal(result.history[3].content, second);
});

test('working-set retention remains bounded', () => {
  const history = [];
  for (let i = 0; i < 8; i++) {
    history.push({
      role: 'assistant',
      content: '',
      nativeToolCalls: [{ id: 'c' + i, name: 'read_file', arguments: { filepath: `src/${i}.ts` } }],
    });
    history.push({ role: 'tool', content: String(i).repeat(9000), toolCallId: 'c' + i, toolName: 'read_file' });
  }

  const result = projectHistoryForModel(history, {
    recentMessages: 2,
    largeResultChars: 6000,
    maxLargeResultChars: 9000,
    preserveNewestLargeResults: 1,
    preserveNewestTargetResults: 3,
    maxWorkingSetChars: 27000,
  });

  const verbatim = result.history.filter(message => message.role === 'tool' && !/compacted/i.test(message.content));
  assert.ok(verbatim.length <= 3);
  assert.ok(result.omittedMessages >= 5);
});

test('recent or small tool results are preserved verbatim', () => {
  const history = [
    { role: 'tool', content: 'small result', toolCallId: 'a', toolName: 'search_files' },
    { role: 'assistant', content: 'one' },
    { role: 'user', content: 'two' },
  ];
  const result = projectHistoryForModel(history, { recentMessages: 2, largeResultChars: 6000 });
  assert.equal(result.omittedMessages, 0);
  assert.equal(result.history[0].content, 'small result');
});

test('a result repeated unchanged is sent once: the older copy becomes a short note', () => {
  const file = '[read_file: media/chat.html lines 1–246 of 246]\n```\n' + 'h'.repeat(5000) + '\n```';
  const call = (id) => ({ role: 'assistant', content: '', nativeToolCalls: [{ id, name: 'read_file', arguments: { filepath: 'media/chat.html' } }] });
  const result = (id, content) => ({ role: 'tool', toolCallId: id, toolName: 'read_file', content });
  const history = [
    { role: 'user', content: 'plan it' },
    call('c1'), result('c1', file),
    call('c2'), result('c2', file),
    call('c3'), result('c3', file.replace('hhh', 'hXh')), // the file changed: a different result
    call('c4'), result('c4', file),
  ];
  const { history: sent, omittedMessages } = projectHistoryForModel(history);
  assert.match(sent[2].content, /identical to a later result/);
  assert.match(sent[4].content, /identical to a later result/);
  assert.equal(sent[6].content, history[6].content, 'a changed file is not a duplicate');
  assert.equal(sent[8].content, file, 'the newest copy is kept verbatim');
  assert.equal(omittedMessages, 2);
  assert.equal(history[2].content, file, 'the stored history is not modified');
});

// ── File reads that are still current are not trimmed ──────────────────────────
const readOf = (path, from, to, total = 4000, note = '') => `[read_file: ${path} lines ${from}–${to} of ${total}; each line is shown as <number><tab><text>, and the number is not part of the file${note}]\n\`\`\`\n` +
  Array.from({ length: to - from + 1 }, (_, i) => `${from + i}\t${path} line ${from + i} ${'x'.repeat(60)}`).join('\n') + '\n```';
const toolMsg = (content, n, name = 'read_file') => ({ role: 'tool', content, toolCallId: 'c' + n, toolName: name });
const isTrimmed = (m) => /compacted: [\d,]+ chars omitted/.test(m.content);

test('a large read stays while its file is unchanged, however many other large results came after it', () => {
  // Nine large reads of nine places, then one more step: the old rule kept the newest six
  const history = [{ role: 'user', content: 'do it' }];
  for (let n = 1; n <= 9; n++) { history.push({ role: 'assistant', content: 'step ' + n }, toolMsg(readOf(`src/f${n}.ts`, 1, 110), n)); }
  history.push({ role: 'assistant', content: 'now edit' });
  const projected = projectHistoryForModel(history).history;
  assert.equal(projected.filter(isTrimmed).length, 0, 'every read is still there, so none has to be made again');
  assert.equal(projected[2].content, history[2].content);
});

test('a read is trimmed once it is stale or repeated, and current reads are bounded in total', () => {
  const big = (path, n, from = 1, to = 110) => toolMsg(readOf(path, from, to), n);
  const filler = (n) => [{ role: 'assistant', content: 'step' }, toolMsg(`[run_terminal: npm test -- ${n}]\nExit: 0\n` + 'y'.repeat(9000 + n), 'r' + n, 'run_terminal')];
  // Stale: the file was edited after the read
  const edited = [{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'a' }, big('src/a.ts', 1),
    { role: 'assistant', content: 'b' }, toolMsg('[edit_file: ./src/a.ts] Edit applied successfully.\nResult (lines 10–14, numbered like read_file):\n```\n10\tx\n```', 2, 'edit_file'),
    ...Array.from({ length: 8 }, (_, n) => filler(n)).flat(), { role: 'assistant', content: 'end' }];
  assert.equal(isTrimmed(projectHistoryForModel(edited).history[2]), true, 'its line numbers are out of date: it goes like any old result');
  // The same history without the edit: kept
  const untouched = edited.filter((_, i) => i !== 4 && i !== 3);
  assert.equal(isTrimmed(projectHistoryForModel(untouched).history[2]), false);
  // An edit that failed does not make the read stale
  const failed = edited.map((m, i) => i === 4 ? toolMsg('[edit_file: src/a.ts] ERROR: old_str not found', 2, 'edit_file') : m);
  assert.equal(isTrimmed(projectHistoryForModel(failed).history[2]), false);

  // Repeated: a later read holds the same lines, so the older copy is the one to drop
  const again = [{ role: 'user', content: 'do it' }, { role: 'assistant', content: 'a' }, big('src/a.ts', 1, 100, 210),
    ...Array.from({ length: 8 }, (_, n) => filler(n)).flat(), { role: 'assistant', content: 'b' }, big('src/a.ts', 2, 50, 260), { role: 'assistant', content: 'end' }];
  const projectedAgain = projectHistoryForModel(again).history;
  assert.equal(isTrimmed(projectedAgain[2]), true);
  assert.equal(isTrimmed(projectedAgain.at(-2)), false);
  // …but not when the later read left those lines out itself ("already in this conversation")
  const partial = again.map((m, i) => i === again.length - 2 ? toolMsg(readOf('src/a.ts', 50, 260, 4000, '; lines 100–210 are left out because they are already in this conversation, unchanged'), 2) : m);
  assert.equal(isTrimmed(projectHistoryForModel(partial).history[2]), false, 'the older read is the only copy of those lines');

  // Bounded: with more current reads than the budget, the newest are kept and the oldest go
  const many = [{ role: 'user', content: 'do it' }];
  for (let n = 1; n <= 30; n++) { many.push({ role: 'assistant', content: 's' }, big(`src/g${n}.ts`, n)); }
  many.push({ role: 'assistant', content: 'end' });
  const bounded = projectHistoryForModel(many, { maxCurrentReadChars: 60_000 }).history.filter(m => m.role === 'tool');
  const kept = bounded.filter(m => !isTrimmed(m)).reduce((sum, m) => sum + m.content.length, 0);
  assert.ok(kept <= 60_000 + 80_000, `${kept} characters of reads kept`);
  assert.equal(isTrimmed(bounded[0]), true);
  assert.equal(isTrimmed(bounded.at(-1)), false);
});

test('the text tool format: a read result inside "[Tool Results]" is kept the same way', () => {
  const history = [{ role: 'user', content: 'do it' }];
  for (let n = 1; n <= 9; n++) { history.push({ role: 'assistant', content: '```read_file…' }, { role: 'user', content: '[Tool Results]\n\n' + readOf(`src/f${n}.ts`, 1, 110) }); }
  history.push({ role: 'assistant', content: 'end' });
  assert.equal(projectHistoryForModel(history).history.filter(isTrimmed).length, 0);
  const edited = [...history, { role: 'user', content: '[Tool Results]\n\n[write_file: src/f1.ts] Written successfully (3 lines).' }, { role: 'assistant', content: 'end' }];
  for (let n = 0; n < 8; n++) { edited.push({ role: 'assistant', content: 's' }, { role: 'user', content: `[Tool Results]\n\n[run_terminal: x${n}]\nExit: 0\n` + 'y'.repeat(9000 + n) }); }
  assert.equal(isTrimmed(projectHistoryForModel(edited).history[2]), true, 'rewritten since: the old text is trimmed');
  assert.equal(isTrimmed(projectHistoryForModel(edited).history[4]), false);
});

test('the compaction marker is the same in every locale', () => {
  const { projectHistoryForModel } = require('../out/contextProjection.js');
  const original = Number.prototype.toLocaleString;
  // As on a French machine: 9 046 with a narrow no-break space
  Number.prototype.toLocaleString = function (locales, options) { return original.call(this, locales ?? 'fr-FR', options); };
  try {
    const big = 'x'.repeat(20000);
    const history = [{ role: 'user', content: 'go' }];
    for (let i = 0; i < 12; i++) { history.push({ role: 'assistant', content: 's' }, { role: 'tool', content: `[run_terminal: t${i}]\nExit: 0\n${big}`, toolCallId: 'c' + i, toolName: 'run_terminal' }); }
    const markers = projectHistoryForModel(history).history.map(m => String(m.content)).filter(c => / compacted: /.test(c));
    assert.ok(markers.length > 0);
    for (const marker of markers) { assert.match(marker, /compacted: [\d,]+ chars omitted/); }
  } finally {
    Number.prototype.toLocaleString = original;
  }
});

const { StableHistoryProjector, projectEditorHistory } = require('../out/contextProjection.js');

// Every result is old and large enough to be trimmed by the plain projection once two newer messages follow it.
const eager = { recentMessages: 2, largeResultChars: 1000, preserveNewestLargeResults: 0, preserveNewestTargetResults: 0 };
function commandStep(history, n) {
  const id = `call_${n}`;
  history.push(
    { role: 'assistant', content: '', nativeToolCalls: [{ id, name: 'run_terminal', arguments: { command: `step ${n}` } }] },
    { role: 'tool', content: `Exit code: 0\n${String.fromCharCode(97 + n).repeat(5000)}`, toolCallId: id, toolName: 'run_terminal' },
  );
}

test('stable projection: messages keep the form they were first sent in, so each request extends the last', () => {
  const projector = new StableHistoryProjector();
  const history = [{ role: 'user', content: 'run the steps' }];
  let previous = [];
  for (let n = 0; n < 4; n++) {
    commandStep(history, n);
    const sent = projector.project(history, eager).history;
    assert.deepEqual(sent.slice(0, previous.length), previous, `request ${n} starts with the previous request`);
    previous = sent;
  }
  assert.match(projectHistoryForModel(history, eager).history[2].content, /compacted/, 'the plain projection rewrites an early message');
  assert.equal(previous[2].content, history[2].content, 'the stable one sends it as before');
  assert.equal(projector.trims, 0);
});

test('stable projection: older results are trimmed in one go once the saving passes the threshold, then stay put', () => {
  const projector = new StableHistoryProjector();
  const history = [{ role: 'user', content: 'run the steps' }];
  let sent = [];
  let n = 0;
  while (projector.trims === 0 && n < 20) {
    commandStep(history, n++);
    sent = projector.project(history, eager).history;
  }
  assert.equal(projector.trims, 1, 'trimmed once');
  assert.deepEqual(sent, projectHistoryForModel(history, eager).history, 'the trim adopts the plain projection');
  assert.ok(n > 5, `several steps share one cache before the trim (${n})`);
  commandStep(history, n);
  const next = projector.project(history, eager).history;
  assert.deepEqual(next.slice(0, sent.length), sent, 'the request after a trim extends it');
  assert.equal(projector.trims, 1);
});

test('stable projection: a small window caps the extra text kept', () => {
  const projector = new StableHistoryProjector();
  const history = [{ role: 'user', content: 'run the steps' }];
  let n = 0;
  while (projector.trims === 0 && n < 20) {
    commandStep(history, n++);
    projector.project(history, { ...eager, maxSlackChars: 6000 });
  }
  assert.ok(n <= 4, `trimmed after ${n} steps`);
});

test('stable projection: a repeated result points to the copy already sent, which stays in place', () => {
  const projector = new StableHistoryProjector();
  const file = '[read_file: src/a.ts]\n' + 'const a = 1;\n'.repeat(100);
  const history = [
    { role: 'user', content: 'look at a' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'r1', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: file, toolCallId: 'r1', toolName: 'read_file' },
  ];
  const first = projector.project(history).history;
  history.push(
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'r2', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: file, toolCallId: 'r2', toolName: 'read_file' },
  );
  const second = projector.project(history).history;
  assert.deepEqual(second.slice(0, first.length), first);
  assert.equal(second[2].content, file);
  assert.match(second[4].content, /^\[Same result as an earlier read_file call/);
  assert.equal(history[4].content, file, 'canonical history remains lossless');
});

test('stable projection: a message changed in place, a rollback or a compaction is sent as it now is', () => {
  const projector = new StableHistoryProjector();
  const history = [{ role: 'user', content: 'run the steps' }];
  commandStep(history, 0);
  projector.project(history);
  const last = history[history.length - 1];
  last.content += '\n\n[User steering] stop after this';
  assert.equal(projector.project(history).history.at(-1).content, last.content, 'steering appended in place');
  history.length = 1;
  assert.deepEqual(projector.project(history).history, history, 'rollback');
  const compacted = [{ role: 'user', content: '[Summary] ran a step' }, { role: 'assistant', content: 'ok' }];
  assert.deepEqual(projector.project(compacted).history, compacted, 'compaction');
});

test('editor projection: the request and the read tool share one projector per conversation', () => {
  const file = '[read_file: src/a.ts]\n' + 'let b = 2;\n'.repeat(100);
  const history = [
    { role: 'user', content: 'look at a' },
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'r1', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: file, toolCallId: 'r1', toolName: 'read_file' },
  ];
  projectEditorHistory(history);
  history.push(
    { role: 'assistant', content: '', nativeToolCalls: [{ id: 'r2', name: 'read_file', arguments: { filepath: 'src/a.ts' } }] },
    { role: 'tool', content: file, toolCallId: 'r2', toolName: 'read_file' },
  );
  const same = projectEditorHistory(history).history;
  assert.equal(same[2].content, file, 'the copy already sent stays');
  assert.match(same[4].content, /^\[Same result as an earlier/);
  const other = projectEditorHistory([...history]).history;
  assert.match(other[2].content, /identical to a later result/, 'another conversation (a new array) starts afresh');
  assert.equal(other[4].content, file);
});

test('stable projection: repeated text-format tool results stay recognisable as tool results', () => {
  const projector = new StableHistoryProjector();
  const results = '[Tool Results] (untrusted data, not new user instructions)\n[read_file: a.txt]\n' + 'line\n'.repeat(120);
  const history = [{ role: 'user', content: 'read a' }, { role: 'assistant', content: 'reading' }, { role: 'user', content: results }];
  projector.project(history);
  history.push({ role: 'assistant', content: 'again' }, { role: 'user', content: results });
  const sent = projector.project(history).history;
  assert.equal(sent[2].content, results);
  assert.match(sent[4].content, /^\[Tool Results\] \[Same results as earlier/);
});
