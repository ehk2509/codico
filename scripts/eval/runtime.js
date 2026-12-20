'use strict';
// Offline measurements of the shipped runtime. No model calls, accounts or network.
// To compare releases pass a path to another built standalone.js as the first argument.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { NodeWorkspace, StandaloneAgent } = require(process.argv[2] ? path.resolve(process.argv[2]) : '../../dist/standalone.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-runtime-'));
const queries = [
  ['where are the checkpoint snapshots pruned', 'checkpointGit.ts'],
  ['auto compact context threshold', 'localServer.ts'],
  ['render search results', 'codeSearch.ts'],
  ['extract symbols by language', 'codeSearch.ts'],
  ['tool call fingerprint', 'toolParser.ts'],
  ['match whitespace edit replacement', 'editMatcher.ts'],
  ['sandboxPolicy', 'commandSandbox.ts'],
  ['parseCliArgs', 'standalone/cli.ts'],
  ['stream completion guard', 'streamCompletion.ts'],
  ['normalize finish reason', 'streamCompletion.ts'],
];
const round = value => Math.round(value * 10) / 10;
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const signal = new AbortController().signal;
async function measure() {
  // Both versions see the same source, with no build products or benchmark answers.
  fs.cpSync(path.resolve(__dirname, '../../src'), path.join(root, 'src'), { recursive: true });
  const workspace = new NodeWorkspace(root);
  let top1 = 0, top3 = 0, chars = 0;
  const times = [];
  const misses = [];
  for (const [query, expected] of queries) {
    const start = performance.now();
    const text = await workspace.execute({ type: 'search_code', query, maxResults: 5 }, signal);
    times.push(performance.now() - start);
    chars += text.length;
    const matches = text.split('\n').map(line => /^(?:\d+\. )?src\/(.+?):\d+[:-]/.exec(line)?.[1]).filter(Boolean);
    if (matches[0] === expected) { top1++; }
    if (matches.slice(0, 3).includes(expected)) { top3++; } else { misses.push(query); }
  }
  // Exact searches always traverse the same source tree. Rare identifiers
  // keep both implementations below the early stop at 60 results.
  const scans = [];
  let exactMatches = 0;
  for (const pattern of ['compactThreshold', 'checkResultHidden', 'resolveEditMatch', 'normalizeFinishReason', 'toolFingerprint']) {
    const start = performance.now();
    const text = await workspace.execute({ type: 'search_files', pattern, isRegex: false }, signal);
    scans.push(performance.now() - start);
    if (text !== 'No matches') { exactMatches += text.split('\n').length; }
  }
  // Instrument actual read requests. This part replays a fixed provider response.
  let calls = 0, reads = 0, active = 0, peak = 0;
  const agent = new StandaloneAgent({ cwd: root, model: 'offline', stream: async function* () {
    if (calls++ > 0) { yield { type: 'content', text: 'Read complete.' }; return; }
    for (const [, file] of queries) {
      yield { type: 'native_tool', call: { name: 'read_file', arguments: { filepath: 'src/' + file, end_line: 20 } } };
    }
  } });
  const execute = agent.workspace.execute.bind(agent.workspace);
  agent.workspace.execute = async (...args) => {
    reads++; active++; peak = Math.max(peak, active);
    try { return await execute(...args); } finally { active--; }
  };
  await agent.run('Read the requested source ranges.');
  // How much of each model request repeats the previous one exactly: what a provider can serve from its
  // prompt cache (or a local server from its KV cache). A session that reads, searches and re-reads files.
  const sent = [];
  let step = 0;
  const session = new StandaloneAgent({ cwd: root, model: 'offline', maxSteps: 40, stream: async function* (history) {
    sent.push(history.map(message => JSON.stringify(message)));
    const n = step++;
    if (n >= 30) { yield { type: 'content', text: 'Done.' }; return; }
    const file = 'src/' + queries[n % queries.length][1];
    yield { type: 'native_tool', call: n % 3 === 2
      ? { id: `s${n}`, name: 'search_files', arguments: { pattern: 'export function', isRegex: false } }
      : { id: `r${n}`, name: 'read_file', arguments: { filepath: file } } };
  } });
  await session.run('Study the code.');
  let repeated = 0, sentChars = 0;
  for (let i = 1; i < sent.length; i++) {
    for (let j = 0; j < sent[i].length && sent[i][j] === sent[i - 1][j]; j++) { repeated += sent[i][j].length; }
    sentChars += sent[i].reduce((sum, text) => sum + text.length, 0);
  }
  console.log(JSON.stringify({
    queries: queries.length, top1, top3, misses, coldMs: round(times[0]), warmMedianMs: round(median(times.slice(1))),
    totalMs: round(times.reduce((a, b) => a + b, 0)), resultChars: chars,
    exactSearchMedianMs: round(median(scans)), exactMatches,
    requestedReads: queries.length, executedReads: reads, peakReads: peak,
    sessionRequests: sent.length, sessionChars: sentChars, cachePrefixPct: round(100 * repeated / sentChars),
  }, null, 2));
}
measure().finally(() => fs.rmSync(root, { recursive: true, force: true })).catch(error => { console.error(error); process.exitCode = 1; });
