/**
 * Agents other than Codico, run on the same holdout tasks for comparison:
 * - claude-code: Claude Code headless (`claude -p`), its evidence read from its stream of events;
 * - oracle: applies the historical fix itself — every task should pass with it, so a failure
 *   shows a broken task or verifier, not a weak agent;
 * - replay: applies the patch an earlier run recorded, to score the same solutions again (after a
 *   verifier is corrected, for example);
 * - codico-cli: Codico's own CLI (`codico agent "<task>" --json`), the same model through OpenRouter, its
 *   evidence read from its JSON events.
 */
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** The text of a tool result's content (a string, or text blocks). */
function resultText(content) {
  if (typeof content === 'string') { return content; }
  return Array.isArray(content) ? content.map(block => block && block.type === 'text' ? block.text : '').join('\n') : '';
}

const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * What a Claude Code run did, from its stream-json events: the change report built from the
 * commands it ran and their results (the same recorder Codico uses), its final reply, and its
 * usage and cost as Claude Code reported them.
 * @param PassportRecorder Codico's recorder (out/patchPassport.js)
 */
function claudeCodeEvidence(stdout, PassportRecorder) {
  const recorder = new PassportRecorder();
  const tools = new Map();
  let result = null;
  let toolCalls = 0;
  let edits = 0;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) { continue; }
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
    if (event.type === 'assistant') {
      for (const block of content) {
        if (block.type === 'tool_use') { tools.set(block.id, block); toolCalls++; }
      }
    } else if (event.type === 'user') {
      for (const block of content) {
        if (block.type !== 'tool_result') { continue; }
        const tool = tools.get(block.tool_use_id);
        if (!tool) { continue; }
        if (tool.name === 'Bash' && tool.input && tool.input.command) {
          recorder.recordCommand(tool.input.command, block.is_error ? 1 : 0, resultText(block.content));
        } else if (FILE_TOOLS.has(tool.name) && !block.is_error && tool.input) {
          // Only when it changed matters here; what the lines were is read from git
          recorder.recordChange(tool.input.file_path || tool.input.notebook_path || '?', '', `edit ${++edits}`);
        }
      }
    } else if (event.type === 'result') {
      result = event;
    }
  }
  const usage = (result && result.usage) || {};
  const promptTokens = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
  const completionTokens = usage.output_tokens || 0;
  return {
    passport: recorder.build() || null,
    finalReply: result && typeof result.result === 'string' ? result.result : '',
    ok: !!result && !result.is_error,
    costUsd: result && Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
    metrics: {
      durationMs: (result && result.duration_ms) || 0,
      steps: (result && result.num_turns) || 0,
      toolCalls,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
  };
}

/**
 * Runs Claude Code on the task in its workspace. It runs with every permission granted
 * (--dangerously-skip-permissions), as a benchmark run must not stop for approvals: the
 * workspace is a throwaway worktree, but the commands run on this machine.
 */
function runClaudeCode(workspace, prompt, { model, timeoutMs, PassportRecorder, command = 'claude' }) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...(model ? ['--model', model] : [])];
  const run = cp.spawnSync(command, args, { cwd: workspace, encoding: 'utf8', timeout: timeoutMs || undefined, maxBuffer: 256 * 1024 * 1024 });
  if (run.error && run.error.code === 'ENOENT') { throw new Error(`Claude Code is not installed: "${command}" was not found.`); }
  const evidence = claudeCodeEvidence(run.stdout, PassportRecorder);
  return { ...evidence, ok: evidence.ok && run.status === 0, timedOut: !!run.error && /ETIMEDOUT/.test(String(run.error)), stderr: run.stderr || '' };
}

/**
 * What a run of Codico's CLI did, from its JSON events (`codico agent --json`): the change report built from
 * its commands and their results and the files it changed (the same recorder as for the other agents), its
 * final answer, and its usage and cost as OpenRouter reported them. A request is a step.
 * @param PassportRecorder Codico's recorder (out/patchPassport.js)
 */
function codicoCliEvidence(stdout, PassportRecorder) {
  const recorder = new PassportRecorder();
  const started = new Map();
  let result = null;
  let requests = 0;
  let toolCalls = 0;
  let edits = 0;
  let reviews = 0;
  let lastText = '';
  let error = '';
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) { continue; }
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'usage') {
      requests++;
    } else if (event.type === 'toolStart') {
      toolCalls++;
      started.set(event.callId, event);
    } else if (event.type === 'toolResult') {
      const text = String(event.text || '');
      if (event.tool === 'run_terminal') {
        // The result starts with the command's exit code; the command is the tool's argument
        const exit = /^Exit code: (-?\d+)/.exec(text);
        const command = (started.get(event.callId) || {}).text || event.argument || '';
        recorder.recordCommand(command, exit ? Number(exit[1]) : (event.ok ? 0 : 1), text.replace(/^Exit code:[^\n]*\n?/, ''));
      } else if ((event.tool === 'edit_file' || event.tool === 'write_file') && event.ok) {
        // Only that it changed matters here; what the lines were is read from git
        recorder.recordChange(event.argument || '?', '', `edit ${++edits}`);
      }
    } else if (event.type === 'review') {
      reviews++;
    } else if (event.type === 'text' && event.text) {
      lastText = event.text;
    } else if (event.type === 'error' && event.message) {
      error = event.message;
    } else if (event.type === 'run_result') {
      result = event;
      if (event.error) { error = event.error; }
    }
  }
  const usage = (result && result.usage) || {};
  const promptTokens = usage.promptTokens || 0;
  const completionTokens = usage.completionTokens || 0;
  return {
    passport: recorder.build() || null,
    finalReply: result && typeof result.text === 'string' && result.text ? result.text : lastText,
    ok: !!result && result.ok === true,
    error,
    costUsd: Number.isFinite(usage.costUsd) ? usage.costUsd : null,
    metrics: {
      durationMs: (result && result.durationMs) || 0,
      // The CLI counts its own model requests; the usage events (one a request, when the provider reports it) otherwise
      steps: result && Number.isFinite(result.steps) ? result.steps : requests,
      toolCalls,
      reviews,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
  };
}

/** The CLI's step cap (`--max-steps` takes at most 100); the extension's eval runs have none. */
const CLI_MAX_STEPS = 100;

/**
 * Runs Codico's CLI on the task in its workspace, one-shot: edits and commands without asking (--auto), as a
 * benchmark run must not stop for approvals; the workspace is a throwaway worktree, but the commands run on
 * this machine. Commands may run 5 minutes, as in the extension (the CLI's own default is 2).
 */
function runCodicoCli(workspace, prompt, { root, model, effort, cliConfig, timeoutMs, PassportRecorder }) {
  const command = codicoCliCommand(workspace, prompt, { root, model, effort, cliConfig });
  try {
    const run = cp.spawnSync(process.execPath, command.args, { cwd: workspace, env: command.env, encoding: 'utf8', timeout: timeoutMs || undefined, maxBuffer: 256 * 1024 * 1024 });
    const evidence = codicoCliEvidence(run.stdout, PassportRecorder);
    return { ...evidence, timedOut: !!run.error && /ETIMEDOUT/.test(String(run.error)), stderr: run.stderr || '' };
  } finally {
    command.cleanUp();
  }
}

/**
 * The command that runs the CLI on a task, and its environment. `cliConfig`: settings of the CLI's own (as in
 * ~/.codico/config.json, such as { autoReview: 'on' }), given to it in a config file of their own (CODICO_CONFIG);
 * none: the CLI's defaults. `extraArgs` follow the usual ones (a test's local model).
 */
function codicoCliCommand(workspace, prompt, { root, model, effort, cliConfig, extraArgs = [] }) {
  const args = [path.join(root, 'packages', 'cli', 'bin', 'codico.js'), 'agent', prompt, '--cwd', workspace, '--model', model,
    '--auto', '--json', '--no-session', '--max-steps', String(CLI_MAX_STEPS), '--command-timeout', '300', ...(effort ? ['--effort', effort] : []), ...extraArgs];
  const env = { ...process.env };
  let folder = null;
  if (cliConfig && Object.keys(cliConfig).length) {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-eval-config-'));
    env.CODICO_CONFIG = path.join(folder, 'config.json');
    fs.writeFileSync(env.CODICO_CONFIG, JSON.stringify(cliConfig, null, 2) + '\n');
  }
  return { args, env, cleanUp: () => { if (folder) { fs.rmSync(folder, { recursive: true, force: true }); } } };
}

/** The files the historical fix changed: what the agent is compared against. */
function referenceFiles(root, baseCommit, fixCommit) {
  const diff = cp.spawnSync('git', ['diff', '--name-only', baseCommit, fixCommit], { cwd: root, encoding: 'utf8' });
  return diff.status === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : null;
}

/** Tests the historical fix rewrote or removed in files that existed before it: what the task is expected to change. */
function expectedTestChanges(root, baseCommit, fixCommit, rewrittenTests) {
  const files = referenceFiles(root, baseCommit, fixCommit) || [];
  const show = (commit, file) => { const r = cp.spawnSync('git', ['show', `${commit}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); return r.status === 0 ? r.stdout : ''; };
  return files.filter(file => /^tests\/(?:[^/]+\/)*[^/]+\.test\.js$/.test(file)).flatMap(file => rewrittenTests(show(baseCommit, file), show(fixCommit, file)));
}

/** The oracle: the historical fix's source changes, applied to the workspace (its tests are left out: they are the verifier's). */
function applyOracle(root, workspace, baseCommit, fixCommit) {
  const patch = cp.spawnSync('git', ['diff', '--binary', baseCommit, fixCommit, '--', '.', ':(exclude)tests', ':(exclude)eval', ':(exclude)*.md'], { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  if (patch.status !== 0) { throw new Error(`git diff of the reference fix failed: ${patch.stderr}`); }
  if (!patch.stdout.length) { return { ok: true, finalReply: 'The reference fix changes no source file.' }; }
  const apply = cp.spawnSync('git', ['apply', '--whitespace=nowarn'], { cwd: workspace, input: patch.stdout, encoding: 'utf8' });
  return apply.status === 0
    ? { ok: true, finalReply: `Applied the reference fix (${fixCommit.slice(0, 12)}).` }
    : { ok: false, finalReply: `The reference fix did not apply: ${apply.stderr.trim()}` };
}

/**
 * A recorded solution: the patch an earlier run left in its results folder (`<task>.patch`), applied as it was.
 * Replaying the same solutions against a corrected verifier shows what the correction changes, and nothing else.
 */
function recordedPatch(folder, runId) {
  const wanted = new Set([`${runId}.patch`, `${runId.replace(/-r\d+$/, '')}.patch`]);
  const found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); } else if (wanted.has(entry.name)) { found.push(full); }
    }
  })(folder);
  return found.sort()[0] || null;
}

function applyRecordedPatch(workspace, patchFile) {
  if (!patchFile) { return { ok: false, finalReply: 'No recorded patch for this task in the replay folder.' }; }
  if (!fs.readFileSync(patchFile, 'utf8').trim()) { return { ok: true, finalReply: `Replayed ${patchFile}: the recorded run changed nothing.` }; }
  const apply = cp.spawnSync('git', ['apply', '--whitespace=nowarn', patchFile], { cwd: workspace, encoding: 'utf8' });
  return apply.status === 0
    ? { ok: true, finalReply: `Replayed ${patchFile}.` }
    : { ok: false, finalReply: `The recorded patch did not apply: ${apply.stderr.trim()}` };
}

module.exports = { claudeCodeEvidence, runClaudeCode, codicoCliEvidence, runCodicoCli, codicoCliCommand, CLI_MAX_STEPS, referenceFiles, expectedTestChanges, applyOracle, recordedPatch, applyRecordedPatch };
