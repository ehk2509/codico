const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { missingVerifierOutModules } = require('./verifierPreflight');
const { evaluateHoldoutResult } = require('./resultPolicy');
const { parseTap, vitestTests, scoreRun, summarizeQuality, scorecardMarkdown, tokenCost, rewrittenTests } = require('./quality');
const { runClaudeCode, runCodicoCli, CLI_MAX_STEPS, referenceFiles, expectedTestChanges, applyOracle, recordedPatch, applyRecordedPatch } = require('./agents');

const root = path.resolve(__dirname, '../..');
/** The VS Code the extension is evaluated in (eval/vscode/runTask.js is given it). */
const VSCODE_VERSION = '1.120.0';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
function has(name) { return process.argv.includes(name); }

const suiteArg = arg('--suite', 'eval/tasks.json');
const suitePath = path.isAbsolute(suiteArg) ? suiteArg : path.join(root, suiteArg);
const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8'));

function safeName(value) { return String(value).replace(/[^a-z0-9._-]+/gi, '_').slice(0, 80); }
function npmCommand() { return process.platform === 'win32' ? 'npm.cmd' : 'npm'; }
function run(command, args, options = {}) {
  const result = cp.spawnSync(command, args, {
    cwd: options.cwd || root,
    env: options.env || process.env,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    timeout: options.timeout,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? String(result.error) : '',
  };
}
function tail(text, max = 12000) {
  const s = String(text || '');
  return s.length <= max ? s : s.slice(-max);
}
/** The model request failures Codico reported during a run (out of credits, rate limited, provider down). */
function providerErrors(record) {
  return (record.metrics?.trace || []).filter(event => event.tool === 'error').map(event => event.target);
}

/** Milliseconds as minutes, one decimal; '-' when not measured. */
function minutes(ms) {
  return Number.isFinite(ms) ? (ms / 60_000).toFixed(1) : '-';
}

function median(values) {
  if (!values.length) { return 0; }
  const xs = [...values].sort((a,b) => a-b);
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function loadVerifier(task, external) {
  if (task.verifierPath) {
    return {
      source: fs.readFileSync(path.join(root, task.verifierPath), 'utf8'),
      label: task.verifierPath,
    };
  }

  // Another project's task: the test file as its fix left it
  if (external) {
    const shown = run('git', ['show', `${task.fixCommit}:${task.verifierFile}`], { cwd: external.dir });
    if (shown.status !== 0) { throw new Error(`Cannot load the verifier of ${task.id}: ${shown.stderr}`); }
    return { source: shown.stdout, label: `${external.url}@${task.fixCommit.slice(0, 12)}:${task.verifierFile}` };
  }

  if (!task.verifierCommit) {
    throw new Error(`Task ${task.id} is missing verifierCommit`);
  }

  const historical = run('git', ['show', `${task.verifierCommit}:tests/${task.verifierFile}`]);
  if (historical.status !== 0) {
    throw new Error(`Cannot load historical verifier for ${task.id}: ${historical.stderr}`);
  }

  return {
    source: historical.stdout,
    label: `${task.verifierCommit}:tests/${task.verifierFile}`,
  };
}

function cleanupEvaluationProcesses(instanceDir) {
  if (!instanceDir || process.platform === 'win32') { return; }

  // Every Electron child carries --user-data-dir under this unique directory.
  // Match only that directory; never kill arbitrary VS Code processes.
  run('pkill', ['-TERM', '-f', instanceDir]);
  run('pkill', ['-KILL', '-f', instanceDir]);
}

/** The project's own test suite in the task workspace, as TAP: each test and whether it passed. */
function projectTests(workspace) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // else node --test reports to a parent runner instead of as TAP
  const tests = run(npmCommand(), ['test', '--', '--test-reporter=tap'], { cwd: workspace, env, timeout: 10 * 60_000 });
  return parseTap(tests.stdout);
}

/**
 * Another project's repository (a suite of its issues): cloned once, with its whole history since tasks start from
 * old commits, and fetched again when a task's commit is missing. --repo-cache sets where the clones are kept.
 */
function externalRepository(config, tasks) {
  const cache = path.resolve(arg('--repo-cache', path.join(os.tmpdir(), 'codico-eval-repos')));
  const dir = path.join(cache, safeName(config.url.replace(/^https?:\/\//, '').replace(/\.git$/, '')));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(cache, { recursive: true });
    const clone = run('git', ['clone', '--quiet', '--no-checkout', config.url, dir], { timeout: 15 * 60_000 });
    if (clone.status !== 0) { throw new Error(`git clone ${config.url} failed:\n${clone.stderr}`); }
  }
  const has = commit => run('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: dir }).status === 0;
  if (tasks.some(task => !has(task.baseCommit) || !has(task.fixCommit))) {
    const fetch = run('git', ['fetch', '--quiet', 'origin'], { cwd: dir, timeout: 15 * 60_000 });
    if (fetch.status !== 0) { throw new Error(`git fetch in ${dir} failed:\n${fetch.stderr}`); }
  }
  return { ...config, dir };
}

/** The vitest command in a workspace: the project the suite names, then the arguments. */
function vitest(external, args) {
  return [npmCommand(), ['exec', '--', 'vitest', 'run', ...(external.tests && external.tests.project ? ['--project', external.tests.project] : []), ...args]];
}

/**
 * Another project's tests in the task workspace, as vitest reports them (JSON): each test, named by its file and
 * the blocks it is in, and whether it passed. Skipped tests are left out. `files`: only those test files.
 */
function externalTests(workspace, external, files = []) {
  const out = path.join(os.tmpdir(), `codico-eval-vitest-${process.pid}-${Date.now()}.json`);
  const [command, args] = vitest(external, ['--reporter=json', `--outputFile=${out}`, ...files]);
  run(command, args, { cwd: workspace, timeout: 20 * 60_000 });
  try { return vitestTests(JSON.parse(fs.readFileSync(out, 'utf8')), workspace); }
  catch { return new Map(); } // no report: the suite did not run, which the comparison reads as a broken build
  finally { fs.rmSync(out, { force: true }); }
}

/** The model's price per token on OpenRouter, or the prices given (dollars per million tokens). */
async function modelPricing(model) {
  const given = [Number(arg('--price-in')), Number(arg('--price-out'))];
  if (given.every(Number.isFinite)) { return { prompt: given[0] / 1e6, completion: given[1] / 1e6 }; }
  try {
    const response = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(15_000) });
    const entry = ((await response.json()).data || []).find(m => m.id === model);
    const pricing = entry && entry.pricing;
    return pricing ? { prompt: Number(pricing.prompt), completion: Number(pricing.completion), cacheRead: Number(pricing.input_cache_read || pricing.prompt) } : null;
  } catch {
    return null;
  }
}

// oracle and noop check the tasks themselves: every task must pass with the historical fix, and fail without any change;
// replay scores the solutions an earlier run recorded (--replay-from <its results folder>) again
const AGENTS = ['codico', 'codico-cli', 'claude-code', 'oracle', 'noop', 'replay'];

async function main() {
  const agentName = arg('--agent', 'codico');
  if (!AGENTS.includes(agentName)) { throw new Error(`--agent must be one of: ${AGENTS.join(', ')}`); }
  const apiKey = process.env.OPENROUTER_API_KEY;
  if ((agentName === 'codico' || agentName === 'codico-cli') && !apiKey) {
    throw new Error('OPENROUTER_API_KEY is required. The benchmark never writes this key to results.');
  }

  const model = arg('--model', agentName === 'codico' || agentName === 'codico-cli' ? 'deepseek/deepseek-v4-flash' : agentName === 'oracle' ? 'reference-fix' : agentName === 'noop' ? 'no-change' : agentName === 'replay' ? 'recorded-patch' : '');
  const replayFrom = arg('--replay-from', '');
  if (agentName === 'replay' && (!replayFrom || !fs.existsSync(replayFrom))) { throw new Error('--agent replay needs --replay-from <results folder of an earlier run>.'); }
  // Settings of the CLI's own for codico-cli, as JSON: { "autoReview": "on" } turns its review of each change on
  const cliConfigText = arg('--cli-config', '');
  let cliConfig = null;
  if (cliConfigText) {
    try { cliConfig = JSON.parse(cliConfigText); } catch { throw new Error(`--cli-config must be JSON, such as {"autoReview":"on"}: ${cliConfigText}`); }
    if (!cliConfig || typeof cliConfig !== 'object' || Array.isArray(cliConfig)) { throw new Error('--cli-config must be a JSON object of CLI settings'); }
  }
  const regressionCheck = !has('--no-regression-check');
  const filterRaw = arg('--filter', '.*');
  const repetitions = Math.max(1, Number(arg('--repetitions', '1')));
  const limit = Math.max(0, Number(arg('--limit', '0')));
  const requestedTimeoutMinutes = Number(arg('--timeout-minutes', String(suite.maxTaskMinutes ?? 0)));
  const timeoutMinutes = Number.isFinite(requestedTimeoutMinutes)
    ? Math.max(0, requestedTimeoutMinutes)
    : 0;
  const requestedMaxTotalTokens = Number(arg('--max-total-tokens', String(suite.maxTotalTokens ?? 0)));
  const maxTotalTokens = Number.isFinite(requestedMaxTotalTokens)
    ? Math.max(0, requestedMaxTotalTokens)
    : 0;
  const filter = new RegExp(filterRaw, 'i');

  let tasks = suite.tasks.filter(task =>
    filter.test(task.id) || filter.test(task.category)
  );
  if (limit > 0) { tasks = tasks.slice(0, limit); }
  if (!tasks.length) { throw new Error(`No tasks match --filter ${filterRaw}`); }
  // A suite of another project's issues: its repository, cloned once; the tasks' workspaces come from it
  const external = suite.repository ? externalRepository(suite.repository, tasks) : null;
  const repoRoot = external ? external.dir : root;

  // Build the current Codico extension before VS Code loads it from
  // extensionDevelopmentPath. Historical task worktrees are compiled separately
  // by their verifier via npm test after the agent finishes.
  // --skip-compile: already compiled (several runs started in parallel from one checkout)
  if (!has('--skip-compile')) {
    const compile = run(npmCommand(), ['run', 'compile'], { inherit: true, timeout: 5 * 60_000 });
    if (compile.status !== 0) { throw new Error('Failed to compile the Codico evaluation extension.'); }
  }

  // The benchmark driver uses the same VS Code test harness as CI, but it is
  // intentionally not a permanent production dependency.
  if (agentName === 'codico') {
    const harness = run(npmCommand(), ['install', '--no-save', '@vscode/test-electron@2.5.2'], { inherit: true });
    if (harness.status !== 0) { throw new Error('Failed to install @vscode/test-electron benchmark harness.'); }
    // VS Code is downloaded once, before the tasks, which then find it cached. A download that breaks off ends its
    // process with an uncaught error (it cost 3 of 28 runs on 2026-12-23), so it runs apart and is tried again.
    let downloaded = false;
    for (let attempt = 1; attempt <= 4 && !downloaded; attempt++) {
      const download = run(process.execPath, ['-e', `require('@vscode/test-electron').downloadAndUnzipVSCode(${JSON.stringify(VSCODE_VERSION)}).then(() => process.exit(0), () => process.exit(1))`], { inherit: true, timeout: 10 * 60_000 });
      downloaded = download.status === 0;
      if (!downloaded) { console.log(`VS Code ${VSCODE_VERSION} did not download (attempt ${attempt} of 4)`); }
    }
    if (!downloaded) { throw new Error(`Could not download VS Code ${VSCODE_VERSION} for the evaluation host.`); }
  }
  // Claude Code's evidence is read with the same recorder as Codico's change report
  const { PassportRecorder } = require(path.join(root, 'out', 'patchPassport.js'));
  const pricing = agentName === 'codico' || agentName === 'codico-cli' ? await modelPricing(model) : null;

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const resultDir = path.join(root, 'eval', 'results', `${stamp}-${safeName(agentName === 'codico' ? model : `${agentName}-${model || 'default'}`)}`);
  fs.mkdirSync(resultDir, { recursive: true });

  const results = [];
  for (const task of tasks) {
    for (let rep = 1; rep <= repetitions; rep++) {
      const runId = repetitions > 1 ? `${task.id}-r${rep}` : task.id;
      const worktreeParent = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-eval-'));
      const workspace = path.join(worktreeParent, 'workspace');
      const rawAgentOutput = path.join(resultDir, `${safeName(runId)}-agent.json`);

      console.log(`\n=== [${results.length + 1}/${tasks.length * repetitions}] ${runId} ===`);
      console.log(`base: ${task.baseCommit.slice(0, 12)}  category: ${task.category}`);

      // How long each phase of the run took, whatever the agent (oracle and noop take no model time, but their setup and tests do)
      const runStarted = Date.now();
      let lapStarted = runStarted;
      const lap = name => { const now = Date.now(); record.timings[name] = now - lapStarted; lapStarted = now; };
      let record = {
        suiteVersion: suite.suiteVersion,
        taskId: task.id,
        repetition: rep,
        category: task.category,
        baseCommit: task.baseCommit,
        model,
        success: false,
        setupOk: false,
        agentOk: false,
        verifierOk: false,
        metrics: null,
        maxTotalTokens,
        // The lean engine runs the CLI's loop: the CLI's step limit, as the codico-cli agent has
        maxIterations: agentName === 'codico' && arg('--engine', '') === 'lean' ? CLI_MAX_STEPS : task.maxIterations ?? 16,
        ...(agentName === 'codico' ? { engine: arg('--engine', '') || 'classic' } : {}),
        changedFiles: [],
        diffStat: '',
        verifier: {},
        invalidVerifier: false,
        timings: {},
      };

      let instanceDir = '';
      let verifierSource = '';

      try {
        const add = run('git', ['worktree', 'add', '--detach', workspace, task.baseCommit], { cwd: repoRoot });
        if (add.status !== 0) {
          throw new Error(`git worktree add failed. Ensure full history is present (git fetch --unshallow or fetch-depth: 0).\n${add.stderr}`);
        }

        // Another project installs its own way (its suite says how: without running its install scripts, say)
        const installWith = ([command, ...args]) => run(command === 'npm' ? npmCommand() : command, args, { cwd: workspace, timeout: 5 * 60_000 });
        const installCommand = external ? external.install : ['npm', 'ci'];
        let install = installWith(installCommand);
        // A commit whose lockfile does not match its package.json (npm ci refuses it): the suite's fallback, then the
        // workspace's tracked files as the commit has them, so that the agent starts from a clean tree
        if (install.status !== 0 && external && external.installFallback) {
          install = installWith(external.installFallback);
          run('git', ['checkout', '--', '.'], { cwd: workspace });
          record.installFallback = true;
        }
        if (install.status !== 0) {
          throw new Error(`${installCommand.join(' ')} failed in task workspace:\n${tail(install.stderr)}`);
        }
        const loadedVerifier = loadVerifier(task, external);
        verifierSource = loadedVerifier.source;
        record.verifierSource = loadedVerifier.label;

        const missingModules = external ? [] : missingVerifierOutModules(verifierSource, workspace);
        if (missingModules.length > 0) {
          record.invalidVerifier = true;
          record.verifier = {
            status: null,
            stderr: `Verifier incompatible with historical base; missing modules: ${missingModules.join(', ')}`,
          };
          throw new Error(record.verifier.stderr);
        }

        lap('setupMs'); // the workspace, its install and the verifier
        record.setupOk = true;
        record.agent = agentName;
        const fixCommit = task.fixCommit || task.verifierCommit;
        record.referenceFiles = fixCommit ? referenceFiles(repoRoot, task.baseCommit, fixCommit) : null;
        record.expectedTestChanges = fixCommit ? expectedTestChanges(repoRoot, task.baseCommit, fixCommit, rewrittenTests) : [];
        // The project's own tests before the agent: what it must not break
        const projectTestsIn = (dir, files) => external ? externalTests(dir, external, files) : projectTests(dir);
        const testsBefore = regressionCheck ? projectTestsIn(workspace) : null;
        lap('testsBeforeMs');
        let finalReply = '';
        let passport = null;
        let costUsd = null;

        if (agentName === 'codico') {
        instanceDir = path.join(worktreeParent, 'vscode-instance');
        fs.mkdirSync(instanceDir, { recursive: true });

        const env = {
          ...process.env,
          CODICO_EVAL_MODE: '1',
          CODICO_EVAL_API_KEY: apiKey,
          CODICO_EVAL_MODEL: model,
          CODICO_EVAL_PROMPT: task.prompt,
          CODICO_EVAL_MAX_ITERATIONS: String(record.maxIterations),
          CODICO_EVAL_MAX_TOTAL_TOKENS: String(maxTotalTokens),
          CODICO_EVAL_ESCALATION_MODEL: arg('--escalation-model', ''),
          CODICO_EVAL_EFFORT: arg('--effort', ''),
          // The extension's agent loop: classic (its own) or lean (the CLI's, with its review)
          CODICO_EVAL_ENGINE: arg('--engine', ''),
          CODICO_EVAL_VSCODE_VERSION: VSCODE_VERSION,
          CODICO_EVAL_OUTPUT: rawAgentOutput,
          CODICO_EVAL_INSTANCE_DIR: instanceDir,
        };
        const agent = run(
          process.execPath,
          [path.join(root, 'eval/vscode/runTask.js'), workspace],
          { env, timeout: timeoutMinutes > 0 ? timeoutMinutes * 60_000 : undefined, inherit: true }
        );
        record.agentOk = agent.status === 0;
        record.agentTimedOut = /ETIMEDOUT/i.test(agent.error);
        cleanupEvaluationProcesses(instanceDir);

        if (fs.existsSync(rawAgentOutput)) {
          const agentJson = JSON.parse(fs.readFileSync(rawAgentOutput, 'utf8'));
          record.metrics = agentJson.metrics || null;
          record.agentCheckpointPartial = Boolean(agentJson.partial);
          finalReply = agentJson.finalReply || '';
          passport = agentJson.passport || null;
          if (!agentJson.ok && !agentJson.partial) {
            record.agentError = agentJson.error || 'evaluation host reported failure';
          }
        } else {
          record.agentError = `evaluation host exited with status ${agent.status} without writing metrics`;
        }
        if (record.agentTimedOut) {
          record.agentError = record.metrics
            ? `evaluation host timed out after ${timeoutMinutes} minutes; partial metrics recovered`
            : `evaluation host timed out after ${timeoutMinutes} minutes without a checkpoint`;
        }
        costUsd = tokenCost(record.metrics, pricing);
        } else if (agentName === 'claude-code') {
          // --claude-command: a Claude Code binary not on PATH (the one bundled with the VS Code extension)
          const result = runClaudeCode(workspace, task.prompt, { model, timeoutMs: timeoutMinutes > 0 ? timeoutMinutes * 60_000 : 0, PassportRecorder, command: arg('--claude-command', 'claude') });
          record.agentOk = result.ok;
          record.agentTimedOut = result.timedOut;
          record.metrics = result.metrics;
          ({ finalReply, passport, costUsd } = result);
          if (!result.ok) { record.agentError = tail(result.stderr, 4000) || 'Claude Code reported an error'; }
        } else if (agentName === 'codico-cli') {
          const result = runCodicoCli(workspace, task.prompt, { root, model, effort: arg('--effort', ''), cliConfig, timeoutMs: timeoutMinutes > 0 ? timeoutMinutes * 60_000 : 0, PassportRecorder });
          if (cliConfig) { record.cliConfig = cliConfig; }
          record.agentOk = result.ok;
          record.agentTimedOut = result.timedOut;
          record.metrics = result.metrics;
          record.maxIterations = CLI_MAX_STEPS;
          ({ finalReply, passport } = result);
          // The cost OpenRouter reported, prompt caching included; from the token prices when it did not
          costUsd = result.costUsd ?? tokenCost(result.metrics, pricing);
          if (!result.ok) { record.agentError = result.error || tail(result.stderr, 4000) || 'The Codico CLI reported an error'; }
        } else if (agentName === 'replay') {
          const result = applyRecordedPatch(workspace, recordedPatch(replayFrom, runId));
          record.agentOk = result.ok;
          record.metrics = { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
          finalReply = result.finalReply;
          costUsd = 0;
          if (!result.ok) { record.agentError = result.finalReply; }
        } else if (agentName === 'noop') {
          record.agentOk = true;
          record.metrics = { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
          finalReply = '';
          costUsd = 0;
        } else {
          const result = applyOracle(repoRoot, workspace, task.baseCommit, fixCommit);
          record.agentOk = result.ok;
          record.metrics = { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
          finalReply = result.finalReply;
          costUsd = 0;
          if (!result.ok) { record.agentError = result.finalReply; }
        }

        lap('agentMs');
        // Capture the agent's edits BEFORE injecting the hidden verifier.
        const status = run('git', ['status', '--porcelain'], { cwd: workspace });
        record.changedFiles = status.stdout.split(/\r?\n/).filter(Boolean).map(line => line.slice(3));
        // Files that did not exist at the base: created by the agent (listed one by one, not by folder)
        const untracked = run('git', ['ls-files', '--others', '--exclude-standard'], { cwd: workspace });
        record.newFiles = untracked.stdout.split(/\r?\n/).filter(Boolean);
        const diffStat = run('git', ['diff', '--stat'], { cwd: workspace });
        record.diffStat = diffStat.stdout.trim();
        // New files too (a test the agent wrote): marked as intended to be added, so the diff shows them
        run('git', ['add', '--all', '--intent-to-add'], { cwd: workspace });
        const patch = run('git', ['diff', '--no-ext-diff'], { cwd: workspace });
        const patchLimit = 200_000;
        const patchText = patch.stdout.length > patchLimit
          ? patch.stdout.slice(0, patchLimit) + '\n... (patch truncated by benchmark)\n'
          : patch.stdout;
        const patchName = `${safeName(runId)}.patch`;
        fs.writeFileSync(path.join(resultDir, patchName), patchText);
        record.patchFile = patchName;
        record.patchTruncated = patch.stdout.length > patchLimit;
        // The project's own tests after the agent, before the hidden verifier joins them
        let testsAfter = regressionCheck ? projectTestsIn(workspace) : null;
        // A test that passed before and fails now is run again: only a failure that repeats is a
        // regression; one that passes the second time is flaky, and recorded as such
        if (testsAfter && testsBefore) {
          const suspects = [...testsBefore.entries()].filter(([name, ok]) => ok && testsAfter.get(name) === false).map(([name]) => name);
          if (suspects.length) {
            // Another project's test files run in parallel (vitest), and some of them share fixed ports: a suspect's
            // file runs again on its own, so a test that only fails beside another one counts as flaky
            const again = projectTestsIn(workspace, external ? [...new Set(suspects.map(name => name.split(' › ')[0]))] : undefined);
            record.flakyTests = suspects.filter(name => again.get(name) === true);
            testsAfter = new Map([...testsAfter].map(([name, ok]) => [name, ok || again.get(name) === true]));
          }
        }

        lap('testsAfterMs'); // the agent's patch, and the project's tests after it
        const verifierName = `__codico_eval_${safeName(task.id)}.test.js`;
        // Another project's verifier sits where its test file was, so that its imports and the test runner find it
        const verifierRelative = external ? path.posix.join(path.posix.dirname(task.verifierFile), verifierName) : `tests/${verifierName}`;
        const verifierDest = path.join(workspace, verifierRelative);
        fs.mkdirSync(path.dirname(verifierDest), { recursive: true });

        // Inject only after the agent stops. The same verifier was preflighted
        // before model invocation without ever entering the task workspace.
        fs.writeFileSync(verifierDest, verifierSource);

        // The hidden verifier executes only after the agent has stopped.
        const [verifyCommand, verifyArgs] = external
          ? vitest(external, [verifierRelative, '-t', task.testNamePattern])
          : [npmCommand(), ['test', '--', `--test-name-pattern=${task.testNamePattern}`, `tests/${verifierName}`]];
        const verify = run(verifyCommand, verifyArgs, { cwd: workspace, timeout: 5 * 60_000 });
        lap('verifierMs');
        record.verifierOk = verify.status === 0;
        record.verifier = {
          status: verify.status,
          stdout: tail(verify.stdout),
          stderr: tail(verify.stderr),
        };
        const resultPolicy = evaluateHoldoutResult(record);
        record.withinTokenBudget = resultPolicy.withinTokenBudget;
        record.success = resultPolicy.success;
        record.finalReply = tail(finalReply, 4000);
        record.evidence = passport;
        record.quality = scoreRun({
          success: record.success, finalReply, passport, changedFiles: record.changedFiles,
          referenceFiles: record.referenceFiles, newFiles: record.newFiles, before: testsBefore, after: testsAfter, expectedChanges: record.expectedTestChanges, costUsd,
          steps: record.metrics?.steps, maxSteps: agentName === 'codico' || agentName === 'codico-cli' ? record.maxIterations : 0,
        });

        try { fs.unlinkSync(verifierDest); } catch {}
      } catch (error) {
        record.error = error instanceof Error ? error.stack || error.message : String(error);
      } finally {
        record.timings.totalMs = Date.now() - runStarted;
        cleanupEvaluationProcesses(instanceDir);
        const file = path.join(resultDir, `${safeName(runId)}.json`);
        fs.writeFileSync(file, JSON.stringify(record, null, 2));
        results.push(record);

        run('git', ['worktree', 'remove', '--force', workspace], { cwd: repoRoot });
        fs.rmSync(worktreeParent, { recursive: true, force: true });
      }

      const errors = providerErrors(record);
      console.log(record.success ? 'PASS' : 'FAIL',
        record.metrics ? `steps=${record.metrics.steps} tools=${record.metrics.toolCalls} tokens=${record.metrics.totalTokens}` : '',
        `agent=${minutes(record.timings.agentMs)}min run=${minutes(record.timings.totalMs)}min`,
        errors.length ? `| model request failed: ${errors[0]}` : '');
    }
  }

  const invalid = results.filter(r => r.invalidVerifier);
  const valid = results.filter(r => !r.invalidVerifier);
  const overBudget = valid.filter(r => r.metrics && r.withinTokenBudget === false);
  const passed = valid.filter(r => r.success);
  const summary = {
    suiteVersion: suite.suiteVersion,
    frozen: suite.frozen,
    agent: agentName,
    model,
    taskCount: results.length,
    validTaskCount: valid.length,
    invalid: invalid.length,
    overBudget: overBudget.length,
    passed: passed.length,
    failed: valid.length - passed.length,
    successRate: valid.length ? passed.length / valid.length : 0,
    medianTokensSuccessful: median(passed.map(r => r.metrics?.totalTokens || 0).filter(Boolean)),
    medianStepsSuccessful: median(passed.map(r => r.metrics?.steps || 0).filter(Boolean)),
    medianToolCallsSuccessful: median(passed.map(r => r.metrics?.toolCalls || 0).filter(Boolean)),
    // Wall-clock time the runner measured: the agent's part of each run, and whole runs (setup, tests and verifier included)
    medianAgentMinutes: Number(minutes(median(results.map(r => r.timings?.agentMs).filter(Number.isFinite)))) || 0,
    totalRunMinutes: Number(minutes(results.reduce((sum, r) => sum + (r.timings?.totalMs || 0), 0))) || 0,
    totalTokens: results.reduce((sum, r) => sum + (r.metrics?.totalTokens || 0), 0),
    totalCostUsd: results.reduce((sum, r) => sum + (r.quality?.costUsd || 0), 0),
    accoAttempts: valid.reduce((n, r) => n + (r.metrics?.acco?.attempts || 0), 0),
    accoChanged: valid.reduce((n, r) => n + (r.metrics?.acco?.changed || 0), 0),
    accoFailOpen: valid.reduce((n, r) => n + (r.metrics?.acco?.failOpen || 0), 0),
    accoCharsSaved: valid.reduce((n, r) => n + (r.metrics?.acco?.charsSaved || 0), 0),
    maxTotalTokens,
    timeoutMinutes,
    quality: summarizeQuality(results),
    generatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(resultDir, 'summary.json'), JSON.stringify(summary, null, 2));
  // An agent without a model (the oracle, noop, a replay) has no steps, tokens or cost: shown as '-', not 0
  const modelless = !['codico', 'codico-cli', 'claude-code'].includes(agentName);
  const modelFigure = value => modelless ? '-' : (value ?? '-');
  // Columns of the context projection and ACCO only when a run used them
  const projected = results.some(r => r.metrics?.projectedCharsOmitted);
  const acco = results.some(r => r.metrics?.acco?.attempts);
  const columns = [
    ['Task', r => `${r.taskId}${repetitions > 1 ? ` r${r.repetition}` : ''}`], ['Category', r => r.category],
    ['Result', r => r.invalidVerifier ? 'INVALID' : (r.metrics && r.withinTokenBudget === false ? 'OVER_BUDGET' : (r.success ? 'PASS' : 'FAIL'))],
    ['Steps', r => modelFigure(r.metrics?.steps)], ['Tool calls', r => modelFigure(r.metrics?.toolCalls)], ['Tokens', r => modelFigure(r.metrics?.totalTokens)],
    ['Cost', r => modelless ? '-' : (Number.isFinite(r.quality?.costUsd) ? `$${r.quality.costUsd.toFixed(3)}` : '-')],
    ['Agent min', r => minutes(r.timings?.agentMs)], ['Tests min', r => minutes((r.timings?.testsBeforeMs ?? NaN) + (r.timings?.testsAfterMs ?? NaN) + (r.timings?.verifierMs ?? NaN))],
    ['Run min', r => minutes(r.timings?.totalMs)],
    ...(projected ? [['Context chars omitted', r => r.metrics?.projectedCharsOmitted ?? '-']] : []),
    ...(acco ? [['ACCO changed/attempts', r => `${r.metrics?.acco?.changed ?? '-'} / ${r.metrics?.acco?.attempts ?? '-'}`], ['ACCO chars saved', r => r.metrics?.acco?.charsSaved ?? '-'], ['ACCO fail-open', r => r.metrics?.acco?.failOpen ?? '-']] : []),
    ['Files changed', r => r.changedFiles.length],
  ];
  const rows = results.map(r => `| ${columns.map(([, value]) => value(r)).join(' | ')} |`);
  const markdown = [
    `# Codico coding holdout — ${suite.suiteVersion}`,
    '',
    `Agent: **${agentName}**${model ? ` · model: **${model}**` : ''}`,
    `Success: **${passed.length}/${valid.length} valid tasks (${(summary.successRate * 100).toFixed(1)}%)**`,
    `Invalid verifier tasks skipped before model invocation: **${invalid.length}**`,
    ...(() => { const failed = valid.filter(r => providerErrors(r).length); return failed.length ? [`Runs with a failed model request: **${failed.length}** (first: ${providerErrors(failed[0])[0]})`] : []; })(),
    `Token ceiling: **${maxTotalTokens > 0 ? maxTotalTokens.toLocaleString() : 'none'}**`,
    `Over-budget valid tasks: **${overBudget.length}**`,
    ...(modelless ? [`No model: no steps, tokens or cost (${agentName})`] : [
      `Median successful tokens: **${summary.medianTokensSuccessful || 'n/a'}**`,
      `Tokens in all: **${summary.totalTokens.toLocaleString()}** · cost in all: **$${summary.totalCostUsd.toFixed(3)}**`,
    ]),
    `Median agent time: **${summary.medianAgentMinutes} min** · all runs: **${summary.totalRunMinutes} min** (setup, the project's tests before and after, and the hidden verifier included)`,
    ...(acco ? [`ACCO changed requests: **${summary.accoChanged}/${summary.accoAttempts}**`, `ACCO provider JSON chars saved: **${summary.accoCharsSaved.toLocaleString()}**`, `ACCO fail-open requests: **${summary.accoFailOpen}**`] : []),
    '',
    `| ${columns.map(([name]) => name).join(' | ')} |`,
    `|${columns.map(([, ], i) => i < 2 ? '---' : '---:').join('|')}|`,
    ...rows,
    '',
    scorecardMarkdown(summary.quality),
  ].join('\n');
  fs.writeFileSync(path.join(resultDir, 'summary.md'), markdown);
  console.log('\n' + markdown);
  console.log(`Results: ${resultDir}`);

  if (invalid.length > 0 || passed.length !== valid.length) { process.exitCode = 1; }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
