#!/usr/bin/env node
/**
 * Builds a suite from another project's issues (eval/tasks-axios.json was made this way), in two steps.
 *
 *   node scripts/eval/mine-issues.js mine --repo axios/axios --clone <its clone> --since 2026-04-01 [--tests tests/unit/] [--max-lines 150] > candidates.json
 *     Pull requests merged since the date that close an issue (GitHub's search, through gh), with what each changed:
 *     the commit it was merged as and the one before it, its source files, its test files and the test names it
 *     added. Kept: those that change source files (at most --max-lines lines of them) and add named tests, all
 *     under --tests.
 *
 *   node scripts/eval/mine-issues.js build --candidates candidates.json --requests requests.json --suite <suite settings.json> > suite.json
 *     The suite: one task per pull request in requests.json ({ "<number>": { "id", "prompt" } }, written by hand
 *     from the issue and the tests, so that the request states everything the hidden tests check). A task's hidden
 *     verifier is the test file with most of the tests its fix added, as the fix left it, filtered to those tests.
 *     The suite settings give its version, description and repository (url, install, installFallback, tests).
 *
 * Then validate: every verifier must fail at its base and pass with the fix (scripts/eval/run.js --agent noop /
 * oracle --suite suite.json).
 */
'use strict';
const cp = require('node:child_process');
const fs = require('node:fs');

const args = process.argv.slice(3);
const arg = (name, fallback) => { const i = args.indexOf(name); return i === -1 ? fallback : args[i + 1]; };
const isTest = file => /(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
const isSource = file => !isTest(file) && /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file) && !/(^|\/)(docs?|examples?|sandbox|\.github)\//.test(file);
const run = (command, argv, options = {}) => cp.execFileSync(command, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });

function mine() {
  const repo = arg('--repo'), clone = arg('--clone'), since = arg('--since');
  const testsUnder = arg('--tests', ''), maxLines = Number(arg('--max-lines', '150'));
  if (!repo || !clone || !since) { throw new Error('mine needs --repo owner/name, --clone <path> and --since <date>'); }
  const [owner, name] = repo.split('/');
  const git = argv => run('git', ['-C', clone, ...argv]);
  const numbers = run('gh', ['api', '-X', 'GET', 'search/issues', '--paginate', '-f', `q=repo:${repo} is:pr is:merged linked:issue merged:>=${since}`, '-f', 'per_page=100', '--jq', '.items[].number'])
    .trim().split('\n').filter(Boolean).map(Number);
  const query = `query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $n) {
    title body mergedAt mergeCommit { oid } closingIssuesReferences(first: 3) { nodes { number title body } } } } }`;
  const candidates = [];
  for (const number of numbers) {
    const pr = JSON.parse(run('gh', ['api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `n=${number}`])).data.repository.pullRequest;
    const fix = pr.mergeCommit && pr.mergeCommit.oid;
    let base, files;
    try {
      base = git(['rev-parse', `${fix}^`]).trim();
      files = git(['diff', '--name-only', base, fix]).trim().split('\n').filter(Boolean);
    } catch { process.stderr.write(`#${number}: commit ${fix} is not in the clone (fetch it)\n`); continue; }
    const tests = files.filter(isTest);
    const source = files.filter(isSource);
    const lines = source.length ? git(['diff', '--numstat', base, fix, '--', ...source]).trim().split('\n').reduce((sum, row) => sum + (Number(row.split('\t')[0]) || 0) + (Number(row.split('\t')[1]) || 0), 0) : 0;
    // The tests the fix added, by name: what its hidden verifier runs
    const added = [];
    for (const file of tests) {
      for (const line of git(['diff', base, fix, '--', file]).split('\n')) {
        const m = /^\+\s*(?:it|test)(?:\.(?:only|concurrent|each\([^)]*\)))?\(\s*(['"`])((?:\\.|(?!\1).)+)\1/.exec(line);
        if (m) { added.push({ file, name: m[2].replace(/\\(.)/g, '$1') }); }
      }
    }
    if (!source.length || lines > maxLines || !added.length || !tests.every(file => file.startsWith(testsUnder))) { continue; }
    candidates.push({
      number, title: pr.title, mergedAt: pr.mergedAt, base, fix, source, tests, lines, added,
      issues: pr.closingIssuesReferences.nodes.map(issue => ({ number: issue.number, title: issue.title, body: issue.body })),
      body: pr.body,
    });
    process.stderr.write('.');
  }
  process.stderr.write(`\n${candidates.length} candidates of ${numbers.length} pull requests\n`);
  return candidates;
}

/** The area of the project a fix is in, from the files it changed (axios's layout; others get 'core'). */
const AREAS = [[/lib\/adapters\/http\.js/, 'http-adapter'], [/lib\/core\/(AxiosError|Axios)\.js/, 'errors'], [/lib\/adapters\/fetch\.js/, 'fetch-adapter'],
  [/lib\/core\/mergeConfig\.js|lib\/utils\.js/, 'config-merge'], [/lib\/helpers\/formDataToJSON\.js/, 'form-data'], [/lib\/core\/AxiosHeaders\.js/, 'headers'],
  [/lib\/core\/InterceptorManager\.js/, 'interceptors'], [/lib\/helpers\//, 'helpers']];
const area = files => (AREAS.find(([pattern]) => files.some(file => pattern.test(file))) || [null, 'core'])[1];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function build() {
  const read = name => JSON.parse(fs.readFileSync(arg(name), 'utf8'));
  const candidates = read('--candidates'), requests = read('--requests'), settings = read('--suite');
  const tasks = [];
  for (const candidate of candidates) {
    const request = requests[candidate.number];
    if (!request) { continue; }
    const byFile = new Map();
    for (const { file, name } of candidate.added) { byFile.set(file, [...(byFile.get(file) || []), name]); }
    const [verifierFile, names] = [...byFile].sort((a, b) => b[1].length - a[1].length)[0];
    tasks.push({
      id: request.id, category: area(candidate.source), issue: candidate.issues[0] && candidate.issues[0].number, pullRequest: candidate.number,
      baseCommit: candidate.base, fixCommit: candidate.fix, prompt: request.prompt, verifierFile,
      testNamePattern: [...new Set(names)].map(escape).join('|'), maxIterations: 0,
    });
  }
  const missing = Object.keys(requests).filter(number => !candidates.some(c => String(c.number) === number));
  if (missing.length) { throw new Error(`requests for pull requests that are not candidates: ${missing.join(', ')}`); }
  return { ...settings, tasks };
}

const mode = process.argv[2];
if (mode !== 'mine' && mode !== 'build') { console.error('usage: mine-issues.js mine|build ... (see the comment at the top)'); process.exit(64); }
process.stdout.write(JSON.stringify(mode === 'mine' ? mine() : build(), null, 2) + '\n');
