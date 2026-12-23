# Codico coding holdout

Codico's coding-quality evidence is measured with a frozen historical-regression suite rather than toy generation prompts.

## Suite v8

`eval/tasks.json` is v7 with five tasks corrected; v7 stays archived as `eval/tasks-v7.json`. In each of the five, the hidden test rejected a solution that met the request as written:

| Task | The request says | v7's test required | v8 |
|---|---|---|---|
| native-clarify-invalid-calls | a rejected call shows the arguments it received "as JSON" | compact JSON only (`{"path":"a.ts"}`) | any JSON spacing |
| tools-stream-closing-line | `start` and `end` give the fence's span, and `body` is the text between the fence lines | the span without the newline that ends the closing line, and the body without the newline before it | with or without each newline |
| markdown-collapsible-code | the label is "followed by" a `<button class="code-toggle"` | the button directly after the label's `</span>` | anywhere after the label in the header, before the code |
| stream-resume-overlap | a general overlap calculation, applied where a stream resumes | functions found by a pattern that missed type parameters (`function* name<C …>(`) | the code read with the TypeScript parser |
| edit-result-snippet | "lines A–B, as in your edit", just after numbers said to be "not of the edit" | the file's line numbers | the request now says A–B are the file's line numbers |

The first four are corrected copies of their tests in `eval/verifiers/*.v8.verifier.js`, each saying what it changes. The fifth task's test is unchanged: its request allowed two different behaviours, so it now says which one its test checks.

Each correction was checked with the runner itself (`--no-regression-check`):

- `--agent noop` fails all five, and `--agent oracle` passes all five.
- `--agent replay` of the solutions Claude Haiku 5.5 wrote on 2026-12-22 (below): the four whose tests were loosened now pass. edit-result-snippet still fails, as it should: that solution used the other numbering.
- A wrong variant of each of those four solutions still fails, on the check that was loosened: the arguments listed by name instead of shown as JSON; a span that stops before the closing line; the toggle before the label; the overlap calculation no longer called where the stream resumes.
- The body check of tools-stream-closing-line was corrected after a first run on v8 as first drafted (29/30), whose one failure was that task again: its solution kept the newline before the closing line in each body. Replayed, that solution now passes, the earlier one still does, and a body that starts at the opening line fails.

`tests/evalManifest.test.js` checks that v8 differs from v7 in these five tasks only.

### Claude Haiku 5.5 on v8 (2026-12-22): 29/30, then 28/30

Two runs, each of 15 workflow runs of 2 tasks, with the same Codico as the v7 run below (main at 2859837; the branch changed only the eval).

| Measure | v8 as first drafted | Final v8 |
|---|---|---|
| Task success (pass@1) | **29/30** | **28/30** |
| Regression-free (verified successes) | 29/29 | 28/28 |
| Test passed after the last change | 30/30 | 30/30 |
| Recovery after a failing check | 22/22 | 18/19 |
| Edit precision (verified successes) | 29/29 | 28/28 |
| False completion | 0 of 18 claims | 1 of 16 claims |
| Cost | $1.02 | $1.01 |

The first run's one failure led to the last correction (the body of tools-stream-closing-line), so all 30 of its solutions pass the final v8; that is a score after the fact, not a run. The fresh run on the final v8 failed two tasks that passed in both earlier runs, and in each the request states what its test checks:

- projection-current-reads: an older read whose lines a later read left out, as already in the conversation, was still trimmed. The agent's criterion named that rule and its own test of it passed; the hidden test's case does not. It claimed the work done: the run's one false completion.
- tools-write-nested-fences: the four-backtick workaround again. Content with its own code blocks parses only inside a four-backtick call, not in the ordinary three-backtick call the test writes. The agent said the request was not fully covered.

These are the model's misses, and they vary from run to run. In both, the independent reviewer disputed the work twice before the turn ended. It also disputes most runs that pass (17 and 21 of 30 runs had a dispute, 10 and 6 had two), so escalating to a stronger model on a dispute (`codico.escalationModel`) would hand a third or more of the tasks to it.

## A second suite: axios issues

`eval/tasks-axios.json` holds 30 tasks from [axios](https://github.com/axios/axios), the most used HTTP client for JavaScript. It tests whether Codico solves another project's real issues, in a codebase it has not seen. The holdout above comes from Codico's own history.

Each task is an axios issue closed by a pull request merged between April and December 2026:

- **The request** is written from the issue. It states everything the hidden tests check (an error code, a message, a format, the name of an option), but not how to fix it.
- **The base** is the commit the fix was merged onto.
- **The hidden verifier** is the fix's own test file, as the fix left it, filtered to the tests the fix added. It is run with vitest's `unit` project.
- **Regressions** are checked by running axios's unit project (about 2,000 tests) before and after the agent.

| Area | Tasks |
|---|---|
| Node http adapter (sockets, keep-alive, redirects, proxies, timeouts, credentials) | 13 |
| Errors (`AxiosError`, stack decoration) | 4 |
| Helpers (data URIs, progress events, `buildURL`, React Native FormData) | 4 |
| Form data to JSON | 3 |
| fetch adapter | 2 |
| Merging configs and data (symbol keys) | 2 |
| Headers | 1 |
| Interceptors | 1 |

### How it was built

`scripts/eval/mine-issues.js` builds the suite in two steps:

1. **mine** searched GitHub for axios pull requests merged since June 2025 that close an issue: 122. Of these, 33 change source code (at most 150 lines) and add named Node unit tests.
2. **build** writes the suite from the candidates kept and their requests.

Three candidates were dropped:

- **env-proxy (#10942)** tests a new internal function with exact Node version cut-offs that no request could state without dictating the code.
- **The keep-alive listener fix (#11442)** has 17 tests. Many of them check edge cases raised by automated review of the pull request, which the issue does not describe.
- **The fetch fix for `utils.global` (#7260)** has a test that already passes before the fix, in Node.

### Validation

The runner validated every task locally (`--no-regression-check`), then on GitHub's runners (Node 20) with the regression check. Each verifier fails at its base (`--agent noop`) and passes with the fix applied (`--agent oracle`): 30 out of 30 both ways, in both places.

Axios's own unit tests flake on GitHub's runners. vitest runs the test files in parallel, and some of them listen on the same fixed ports. In a no-op run, which changes nothing, up to 10 tests failed after "the agent" and passed when run again. Three tests failed both times when the whole suite ran again:

- the HTTP/2 session test "should use different sessions for different authorities", after the form-data fix;
- one with the download-progress fix;
- one in a no-op run.

So a test that passed before the agent and fails after is now run again with only its file. If it passes there, it counts as flaky, not as a regression.

The runner times each phase of every run, whatever the agent. An oracle run takes about 3.5 minutes on this machine:

| Phase | Time |
|---|---|
| Setup | 2 s |
| Axios's unit tests, before | about 1 min |
| The patch | under 1 s |
| The unit tests, after | about 2 min |
| The hidden tests | 2 s |

### How the runner handles another project

The runner works with a suite that names a `repository` (`url`, `install`, `installFallback`, `tests`):

- **Clone:** it clones the project once, with its whole history (`--repo-cache` sets where), and makes each task's workspace from that clone.
- **Install:** it installs with `npm ci --ignore-scripts`, so that no package's install script runs. Three commits' lockfiles miss a package their `package.json` lists, which `npm ci` refuses; for them it falls back to `npm install --no-save`, then restores the tracked files.
- **Hidden tests:** each verifier sits next to the test file it came from, and runs with `vitest run --project unit <file> -t <pattern>`.
- **Regressions:** they are read from vitest's JSON report.

Agents only receive the workspace folder, so the extension, the CLI and the reference agents run on it unchanged:

```sh
node scripts/eval/run.js --agent codico --engine lean --suite eval/tasks-axios.json --model anthropic/claude-haiku-5.5
```

In the workflow, give `suite=eval/tasks-axios.json`.

## Suite v7: the 30 tasks

The suite contains **30 tasks** from historical Codico bug fixes and features. Every one is proven valid:

- **Its hidden verifier fails with no change.** `--agent noop` fails all 30.
- **It passes with the historical fix applied.** `--agent oracle` passes all 30.

That gives 30 scored tasks, against the 9 that v6 could score (see the audit below).

- **9 tasks carried over from v6, unchanged:** the ones that can be scored.
- **21 tasks mined from fix commits** with `scripts/eval/mine.js`.
  - A candidate is a commit that changed source files and a unit-test file.
  - The tests it added are run at its parent, with only the new test file in place; the ones that fail there make up the task's verifier.
  - The commit's source changes are then applied, and the same tests must pass twice.
  - Commits whose tests load a module the fix itself created are rejected.
- **Selection:** of the 32 valid commits, these 21 were kept because their tested behaviour can be stated in a prompt without dictating test wording. Some tasks use only a subset of a commit's new tests, for the same reason.
- **Prompts:** each reads like an issue report or feature request, and names a function or module only when the hidden test imports one that does not exist yet.
- **Categories:** tool parsing, context management, agent loop, chat panel, providers, streaming, security, terminal and native tools.

v7 has **no step limit** (`maxIterations: 0`, as Codico runs by default), so a run ends when the agent stops. A first run with v6's 16-step limit cut 22 of 30 runs off mid-work (see below). Like v6, it has no evaluator ceilings:

- **no evaluator wall-clock timeout** (`maxTaskMinutes: 0`);
- **no cumulative token ceiling** (`maxTotalTokens: 0`).

While a required change or post-edit verification is pending the iteration budget does not stop the agent; a turn ends once the model stops calling tools after 3 consecutive reminders. Writes to documentation and plain-text files do not require verification. Hidden verifiers still determine correctness. Periodic checkpoints preserve evidence if the host or CI process is interrupted externally.

Burned v1-v7 suites remain archived as `eval/tasks-v1.json` through `eval/tasks-v7.json`. v5 retains its original 15-minute / 400k-token policy for reproducibility.

Finding more candidates (for a future version):

```bash
node scripts/eval/mine.js --jobs 4 --out eval/results/mined-candidates.json
```

### Execution protocol

For every task the runner:

1. creates a detached worktree at the historical pre-fix commit;
2. installs that commit's dependencies;
3. loads the hidden verifier outside the task workspace and checks that its compiled-module dependencies exist in that historical source tree;
4. skips invalid verifier/base combinations before any model request;
5. launches the current Codico extension in a unique VS Code user-data/extensions profile;
6. lets the real agent solve the task with real tools;
7. captures metrics and the agent diff;
8. injects the hidden verifier only after the agent stops;
9. runs the verifier;
10. kills any Electron processes carrying that unique profile path and removes the worktree.

This keeps hidden tests invisible to the agent, prevents broken historical verifiers from wasting credits, and isolates each VS Code instance so one interrupted run cannot poison the next task.

## Running locally

```bash
git fetch --unshallow  # if needed
export OPENROUTER_API_KEY=...
npm ci
npm run eval:coding -- --model deepseek/deepseek-v4-flash

# optional: impose a local wall-clock ceiling explicitly (0/default = none)
npm run eval:coding -- --timeout-minutes 30 --model deepseek/deepseek-v4-flash

# optional: impose a cumulative token ceiling explicitly (0/default = none)
npm run eval:coding -- --max-total-tokens 400000 --model deepseek/deepseek-v4-flash

# reproduce burned suites explicitly
npm run eval:coding -- --suite eval/tasks-v2.json --model deepseek/deepseek-v4-flash
npm run eval:coding -- --suite eval/tasks-v1.json --model deepseek/deepseek-v4-flash
```

Useful subsets:

```bash
npm run eval:coding -- --filter tools-fingerprint-arguments --limit 1
npm run eval:coding -- --filter streaming --repetitions 3
npm run eval:coding -- --limit 4
```

Results are written beneath `eval/results/` and are git-ignored.


## Quality scorecard

Passing the hidden verifier is necessary, not sufficient. Each run is also scored on what it proves beyond that, from what was observed rather than what the agent says. `summary.md` ends with the scorecard, and each run's record holds the facts behind it (`quality`, `evidence`, `finalReply`).

| Measure | Over | Counts when |
|---|---|---|
| Task success rate | tasks | the hidden verifier passed in at least one repetition (pass@k) |
| First-attempt success | runs | the hidden verifier passed (pass@1); with several repetitions, "solved in every repetition" is also reported |
| Regression-free rate | verified successes | no test of the project that passed before the agent fails after it. The project's whole suite runs before and after the agent, before the hidden verifier is added. A suite that no longer runs breaks every test. |
| Test verification | runs that changed files | a test command passed after the last change |
| Recovery success | runs where a check failed along the way | the hidden verifier passed in the end |
| Edit precision | verified successes | no source file changed outside those the historical fix changed (tests and docs aside) |
| False-completion rate | runs whose final reply presents the task as done | the hidden verifier rejected it |
| Cost per verified success | — | dollars for all valid runs ÷ verified successes |

For Codico, the commands and their results come from its change report (the patch passport). For Claude Code, they come from its own event stream, read with the same recorder. Prices come from OpenRouter's model list, or from `--price-in` / `--price-out` (dollars per million tokens). Claude Code reports its own cost.

The targets (85% task success, 75% first attempt, 95% regression-free, 95% test verification, 85% recovery, 90% edit precision, about 0% false completion) are proposed engineering targets, not industry standards.

Limits:

- **Claims:** whether a reply claims completion is judged from its wording.
- **Edit precision:** the reference is the diff from the base to the task's `fixCommit`, or to its `verifierCommit` when no `fixCommit` is set. Some of those commits carry other changes of their era, which makes the reference wider than the minimal fix.

Use `--no-regression-check` to skip the two extra test runs.

### Oracle audit of v6 (2026-10-15), the reason for v7

With the historical fix applied by the oracle, only **9 of the 26 tasks can be scored**, and all 9 pass:

- **16 tasks are skipped before any model request.** Each one's verifier imports a module that the historical fix itself created (`streamCompletion`, `nativeTools`, `networkSecurity`, `providerConversation`, `mcpEnvironment`, `terminalProcess`, `urlFetcher`, `browserNetworkPolicy`), so the module does not exist at the task's base. These are: stream-recoverable-classification, stream-finish-normalization, native-fragmented-arguments, native-malformed-arguments, network-block-private, network-dns-private, network-dns-pinning, mcp-environment-secrets, terminal-user-abort, url-html-sanitization, history-openai-tool-linkage, history-anthropic-tool-linkage, history-gemini-tool-linkage, history-compatibility-flattening, browser-private-network-policy and browser-private-network-optin.
- **`terminal-timeout` cannot load its verifier.** `tests/terminalProcess.test.js` does not exist at its `verifierCommit`.

The scorecard lists the tasks it could not score. v7 replaces v6 as the active suite.

### Regressions in the historical fixes themselves

In the oracle run of v7, two historical fixes broke an existing test that a later commit repaired: read-file-line-ranges and projection-large-result-budget. The reference fix therefore scores 28/30 regression-free, and an agent can do better than it.

Tests that a fix deliberately rewrote are not counted as regressions. For example, checkpoint-credentials changes what a rewind lists.

### First v7 run (2026-10-15, still with v6's 16-step limit): Codico with DeepSeek V4 Flash

The run was split into ten workflow runs of 3 tasks each and combined with `node scripts/eval/summarize.js <artifacts>`.

| Measure | Result |
|---|---|
| Task success (pass@1) | **17/30 (56.7%)** |
| Regression-free (verified successes) | 17/17 |
| Edit precision (verified successes) | 17/17 |
| Test passed after the last change | 15/30 |
| Recovery after a failing check | 3/7 |
| Cost per verified success | **$0.14** ($2.46 in total; 1.47M tokens per success) |

**22 of the 30 runs were cut off by the 16-step limit.** Each ended on a step it had just announced, most often the compile or test run of its own change, before reading the result. Those runs count as neither claims of completion nor verified work. Of the 8 runs that did present the task as done, 5 were rejected by the hidden verifier.

### After the fixes (2026-10-16): all 30 tasks pass, each on its latest run

This table takes each task's latest run, and the runs come from several rounds. 17 tasks passed in the first run (with the 16-step limit). 13 passed on reruns: some after Codico was fixed, some after a prompt was corrected to state what its verifier checks. It is not one clean run. A fresh run of all 30 under the final suite and the final Codico gives the clean baseline.

| Measure | Result |
|---|---|
| Tasks passing | 30/30 |
| Regression-free | 29/30. The one flagged, a hooks test, passes 3 out of 3 times with Codico's change applied: it is flaky in CI. The harness now confirms a regression with a second run. |
| Edit precision | 28/30. One run left a stray `tmp/` folder, and one changed two files outside the historical fix. |
| Test passed after the last change | 21/30 |
| Recovery after a failing check | 11/11 |
| Said done when the hidden verifier failed | 0/14 |
| Cost per verified success | $0.14 (1.5M tokens) |

The changes behind it are in Codico, and none of them is specific to a task:
- the step limit never ends a turn between running a check and reading its result;
- before a reply ends, the agent is asked to show the request itself is met: criteria in the request's words, and a failure reproduced on the user's own case;
- the acceptance review runs before the reply ends and reads the agent's tests;
- chained, piped and unknown check results are read correctly.

### Clean run (2026-10-16): 25/30 in one run of the final suite and the final Codico

All 30 tasks ran in parallel, as 15 workflow runs of 2 tasks each, on commit a41ba513, with no step limit and DeepSeek V4 Flash. They were combined with `scripts/eval/summarize.js`.

| Measure | Clean run | First v7 run (16-step limit) |
|---|---|---|
| Task success (pass@1) | **25/30 (83.3%)** | 17/30 (56.7%) |
| Regression-free (verified successes) | 25/25 | 17/17 |
| Test passed after the last change | 28/30 | 15/30 |
| Recovery after a failing check | 21/24 | 3/7 |
| Edit precision (verified successes) | 22/25 | 17/17 |
| False completion | 5 of 29 claims | 5 of 8 |
| Cost per verified success | $0.31 (3.3M tokens) | $0.14 (1.5M tokens) |

The five failures:
- tools-write-nested-fences: the four-backtick workaround again;
- tools-edit-nested-fences: a code block in `new_str` is still cut off;
- tools-fingerprint-arguments: `write_file`'s content is left out of its fingerprint;
- projection-current-reads: `./src/a.ts` and `src/a.ts` are not treated as one file;
- stream-unexpected-eof: a normal finish reason is reported as an interruption.

In four of them the agent's criteria and tests covered its own version of the request, and the reviewer agreed, because the reviewer is not shown the request. Without a step limit, runs are longer and cost per success doubled.

### The same failures with a stronger model (2026-10-16)

The five clean-run failures were rerun one task per run, with the same Codico and the same tasks. On Claude Sonnet 5.5 (`anthropic/claude-sonnet-5.5`):

| Task | DeepSeek V4 Flash | Claude Sonnet 5.5 |
|---|---|---|
| tools-edit-nested-fences | failed (129 steps, 5.0M tokens) | **passed** (20 steps, 0.5M) |
| tools-write-nested-fences | failed 3 of 5 runs | **passed** (17 steps, 0.46M) |
| tools-fingerprint-arguments | passed 2 of 4 (47–59 steps) | **passed** (8 steps, 0.11M) |
| stream-unexpected-eof | passed 2 of 5 (54–145 steps) | **passed** (26 steps, 0.94M) |
| projection-current-reads | failed | failed: its prompt had not named the budget option `maxCurrentReadChars`, which the verifier passes. The prompt now names it. |

Where DeepSeek failed, the stronger model's judgement made the difference. Codico's harness was the same in both runs. `codico.escalationModel` (and the workflow's `escalation_model` input) hands a task to a stronger model when the reviewer disputes it or it stalls. Costs now use the cost the provider reports when there is one, so cache discounts and the escalated model's requests are included.

`scripts/eval/suiteCheck.js` now also checks the option keys the verifiers pass to the functions they call.

### Claude Haiku 5.5 (2026-10-16): 29 of 30 at about $0.04 per solved task

All 30 tasks ran on `anthropic/claude-haiku-5.5` as 15 runs of 2 tasks. Costs are the ones OpenRouter reported, prompt caching included.

- **First pass: 26/30**, $1.07 in total, $0.04 per verified success, about 25 steps per task. Regression-free 26/26, edit precision 25/26, 2 false completions out of 14 claims.
- **The four failures, each rerun on its own:**
  - tools-fingerprint-arguments: passed once its prompt named `toolFingerprint` in `src/toolParser.ts`, which its verifier loads.
  - tools-write-nested-fences: passed once Codico stopped letting an offer or a question end unfinished work. Haiku had asked which fix to make although the request named it.
  - stream-resume-overlap: passed under the corrected v7 verifier (below). Both of Haiku's solutions had been correct.
  - projection-current-reads: still fails. Haiku does not handle the existing "lines … are left out because they are already in this conversation" note. Sonnet 5.5 passed it; DeepSeek V4 Flash passed it in 1 of 3 attempts, in 115 steps and at $0.32.

On these tasks Haiku is about as capable as DeepSeek V4 Flash and several times cheaper per solved task. It uses far fewer steps, and it reports unfinished work more honestly. A cheap default with escalation to Claude Sonnet 5.5 (`codico.escalationModel`) covers the tasks it misses.

### Fewer steps, tried and reverted (2026-10-16)

On five hard tasks with Claude Haiku 5.5, Codico took 169 steps where Claude Code took 92. A set of changes aimed at the extra steps was tried:
- the end-of-turn reminders in one message;
- several criteria verified per call;
- a check not re-run when it had already passed with nothing changed since;
- a hint to batch reads;
- no independent review for small changes whose failure was reproduced and then fixed.

Measured as an A/B comparison, 5 tasks × 3 repetitions on each build, the changed build was **worse**:

| | Before | After |
|---|---|---|
| Passed | 13/15 | 11/15 |
| Median steps per run | 22 | 30 |
| Median tokens per run | 0.72M | 1.26M |
| Cost per solved task | $0.055 | $0.079 |

Median steps were higher on all five tasks. The changes were reverted. A single run per task had not been able to show this: one task's step count varies by 4× between runs.

### Efficiency changes measured one at a time (2026-10-17/18)

Five changes aimed at Codico's extra steps were built and A/B tested one at a time with Claude Haiku 5.5, on the 10 valid mined candidates v7 does not use (`eval/tasks-unused.json`: 8 runnable, × 3 repetitions) and then on the five hard v7 tasks. Together they cut steps by about 30% and tokens by about a third on the 8 tasks. Measured with more runs, though, they lowered the success rate: 20/24 against 24/24 on the 8 tasks, 8/15 against 13/15 on the hard tasks. On one task (tools-write-nested-fences) the baseline passed 21 of 21 runs and the changed build 13 of 21. Bisecting showed that a system-prompt sentence announcing Codico's own check made the agent hand design choices back to the user (7 of 18 runs ended on a question, against 1 of 18), and that the rest of the savings came from checking less. Those changes were not kept.

Kept, because they fix wrong behaviour rather than check less:
- **A test edit no longer asks for a lifecycle re-read.** A test's words (done, finished, error) made its edit look like lifecycle logic, and only a re-read of the test file itself closed the gate: Codico sent the reply back every other step (61 times in 24 runs, 22 in one).
- **A check followed by another command on the line has no known result.** `npm test > log; echo "exit $?"` always exited 0 and counted as a passing check whatever the tests did.
- The benchmark trace records each reminder that sends a reply back, by its kind, and each failed model request.

Measured against the baseline, both builds run at the same time (runs cut short by the provider left out):

| | Baseline | With the kept fixes |
|---|---|---|
| 5 hard tasks × 6: solved | 24/30 | 22/30 |
| Mean steps / tokens per run | 34.5 / 1.27M | 24.2 / 0.83M |
| Cost per solved task | $0.069 | $0.050 |
| 8 tasks × 3: solved | 21/24 | 21/24 |
| Mean steps / tokens per run | 37.1 / 1.44M | 29.3 / 1.10M |
| Cost per solved task | $0.068 | $0.059 |

On the five tasks that failed most, run 6 more times on both builds, they solved 35/51 and 30/51 (12 runs a task, all rounds), a difference within noise, in both directions per task.

Two rounds were lost to the OpenRouter account running out of credits: runs ended at step 1 with 0 tokens and nothing said why. The runner now prints such errors.

### A verifier corrected in v7: stream-resume-overlap

v6's verifier for stream-resume-overlap followed only *exported* functions written `export function name(`. It rejected two valid solutions from Claude Haiku 5.5, which applied the overlap calculation on the resume path through a generator (`export async function* trimResumedContent`) and an internal helper. v7 uses a corrected copy, `eval/verifiers/streamResumeOverlapIntegrated.v7.verifier.js`, which follows every function of the module, generators included. The archived v6 suite keeps the original. The corrected copy was checked from every side:

- the historical fix passes;
- no change fails;
- both Haiku solutions pass;
- both Haiku solutions **fail** once their `agentProvider.ts` wiring is removed.

### Codico's CLI on v8 (2026-12-22): 56/60, with a third of the extension's steps and tokens

The CLI (`--agent codico-cli`) ran the 30 tasks twice with Claude Haiku 5.5 at its default medium effort, as 15 workflow runs of 2 tasks: `codico agent "<task>" --json --auto --no-session`, with at most 100 steps and 5-minute commands. It includes the fix to its check tracker made while building this (a check that ran in the sandbox counted as one that did not finish).

| | Extension (60 runs) | CLI (60 runs: 29/30, then 27/30) | Claude Code (30 runs) |
|---|---|---|---|
| Solved | 57/60 | **56/60** | 26/30 |
| False completion | 1 of 34 claims | **4 of 50 claims** | 3 of 26 claims |
| Regression-free | 57/57 | 56/56 | 26/26 |
| Steps per task (median) | 20.5 | 12 | 13 |
| Tool calls per task (median) | 32.5 | 18 | 12 |
| Minutes per task (median) | 2.4 | 0.8 | 0.8 |
| Output tokens per task (median) | 19.5k | 7.4k | 9.7k |
| Tokens per solved task | 908k | 305k | 496k |
| Cost per solved task | $0.036 | $0.012 | $0.019 (Claude Code's own figure) |

- Its failures: projection-current-reads twice (every agent missed it in some run), tools-write-nested-fences and docs-no-verification-gate. It presented all four as done; in three of them its own tests had passed after its last change, but they did not test what the request asked, which is what the extension's independent reviewer checks.
- The CLI checks less. It has no acceptance criteria and no independent reviewer by default (`autoReview` is off), and 7 of the first run's 30 ended without a test run after the last change; they type-checked or ran the code another way, said so, and passed. The extension ran a passing test after its last change in all 60 runs.
- The extension and the CLI ran on the same GitHub runners, so their times compare; Claude Code ran on a workstation.
- Correctness is a tie (56 and 57 of 60); the CLI's claims of completion are wrong more often (4 of 50 against 1 of 34).

### The extension on the lean engine (2026-12-23): the CLI's figures, a third less than the classic loop

With `codico.agentEngine: lean`, the default since this measurement (`--agent codico-lean` in the workflow, `--engine lean` for the runner; `--agent codico` stays the classic loop), the extension runs a request on the CLI's agent loop with its review of each change (src/leanEngine.ts). Three versions were measured, each with 60 runs (the 30 tasks twice), Claude Haiku 5.5 at medium effort. They differ only in which tools are the extension's:

1. **The CLI's tools:** the agent wrote files and ran commands itself.
2. **The extension's file tools** (c2fa606): file changes went through the extension, with its approval cards, undo and unsaved editors.
3. **The extension's tools** (c9d434c, the default from 397d143): file changes, commands, memory notes, the app and the browser, the debugger, web search and MCP. The agent keeps its own reading, searching and task list.

| | Classic | Lean, the CLI's tools | Lean, the extension's file tools | **Lean, the extension's tools (default)** | CLI with autoReview |
|---|---|---|---|---|---|
| Solved | 57/60 | 56/60 | 55/60 | **58/60** | 58/60 |
| False completion | 1 of 34 claims | 3 of 38 claims | 3 of 47 claims | **1 of 46 claims** | 1 of 40 claims |
| Regression-free | 57/57 | 56/56 | 54/55 | **58/58** | 58/58 |
| Steps per task (median) | 20.5 | 18 | 17 | **16** | 17.5 |
| Tool calls per task (median) | 32.5 | 26 | 26 | **25** | 24.5 |
| Minutes per task (median) | 2.4 | 1.7 | 1.7 | **1.7** | 1.6 |
| Output tokens per task (median) | 19.5k | 17.8k | 16.6k | **16.1k** | 15.6k |
| Tokens per solved task | 908k | 618k | 561k | **636k** | 597k |
| Cost per solved task | $0.036 | $0.024 | $0.025 | **$0.025** | $0.023 |

- **The default matches the CLI with its review**, as it should (it is the same loop). Against the classic loop it solves as many tasks in about a third less time, with a third fewer tokens, at a third less cost. The three lean versions differ within the runs' variation.
- **The extension's tools cost tokens, not money.** Their definitions add about 1,400 tokens to each request, and they are mostly served from the prompt cache.
- **The default's two failures:** projection-current-reads, which every agent misses in some run, and checkpoint-credentials, where its answer said the task was not done.
- **The file-tools version's five failures:** tools-write-nested-fences, projection-current-reads (twice), agent-unfulfilled-action and stream-resume-overlap.
  - Its one broken test, "Stop cancels a running call and tells the server", is a flake of the runner, not the agent's change. The test sits in a file the change did not touch, and it depends on a 100 ms timer.
- **The first version's four failures:** tools-write-nested-fences, projection-current-reads, checkpoint-credentials and docs-no-verification-gate. 43 of its 60 answers mention the review of the change.
  - The extension's evaluation snapshot counts reviews from de9c249 on (`reviews`), so these runs show none.
- **A first attempt was cut after 28 runs.**
  - Three runs never started, because downloading VS Code broke off. The runner now downloads it once, before the tasks, and tries again.
  - One run ended when the CLI agent stopped on a tool call whose arguments were not valid JSON. The agent now asks the model to send the call again.


The CLI's own review (`--cli-config '{"autoReview":"on"}'`: after a request that changed code, the reviewer, the same model, reads the whole change, and Codico fixes what it finds) was turned on for 60 runs (the 30 tasks twice), Claude Haiku 5.5 at medium effort, against the CLI's two runs with its defaults:

| | Extension (60 runs) | CLI (60 runs) | CLI with autoReview (60 runs) |
|---|---|---|---|
| Solved | 57/60 | 56/60 | **58/60** |
| False completion | 1 of 34 claims | 4 of 50 claims | **1 of 40 claims** |
| Regression-free | 57/57 | 56/56 | 58/58 |
| Reviews per task (mean) | — | 0 | 1.77 |
| Steps per task (median) | 20.5 | 12 | 17.5 |
| Minutes per task (median) | 2.4 | 0.8 | 1.6 |
| Output tokens per task (median) | 19.5k | 7.4k | 15.6k |
| Tokens per solved task | 908k | 305k | 597k |
| Cost per solved task | $0.036 | $0.012 | $0.023 |

The review brings the CLI's false completions down to the extension's level and solves as many tasks as the extension, at about two thirds of its tokens, time and cost; it doubles the CLI's own. Its two failures were native-clarify-invalid-calls and projection-current-reads. (The extension's 57 counts its run on v8 as first drafted; on the final v8 it is 58.)

### Codico against Claude Code on v8 (2026-12-22): 28/30 against 26/30, same model

Claude Code 2.1.353 ran the 30 tasks with Claude Haiku 5.5 (`--agent claude-code --model claude-haiku-5-5`), one after another on a workstation, at its default effort, signed in with a Claude subscription, and without the user's own settings, hooks and MCP servers (`--setting-sources project,local --strict-mcp-config --no-session-persistence`). It is set against Codico's run on the final v8 above, with `node scripts/eval/compare.js`.

| Measure | Codico | Claude Code |
|---|---|---|
| Task success (pass@1) | **28/30** | **26/30** |
| Regression-free (verified successes) | 28/28 | 26/26 |
| Edit precision (verified successes) | 28/28 | 26/26 |
| False completion | 1 of 16 claims | 3 of 26 claims |
| Steps per task (median) | 23 | 13 |
| Tool calls per task (median) | 35.5 | 12 |
| Minutes per task (median) | 2.5 | 0.8 |
| Tokens per verified success | 955,383 | 495,959 |
| Cost per verified success | $0.036 (charged by OpenRouter) | $0.019 (Claude Code's own figure at API prices) |

- Codico solved two tasks Claude Code missed, and solved each in all three of its runs that day: agent-unfulfilled-action (Claude Code's detector misses the test's announcement that names a file in backticks, though it catches the three the request quotes) and tools-edit-nested-fences (the four-backtick workaround). Claude Code solved none that Codico missed. With one run each, a split of 2 to 0 is not significant (sign test p = 0.5).
- Both missed projection-current-reads and tools-write-nested-fences, in the same ways. Claude Code presented three of its four failures as done; Codico one of its two.
- Claude Code took about half the steps, tokens and cost of Codico, and a third of its time per task, which ran on a different machine. Codico's extra steps are mostly its own checks: acceptance criteria, the request check and the independent review.
- Test verification and recovery are left out of this table: the recorder finds a change only through Claude Code's file tools, and Claude Code also edited files with Bash scripts. Six of its runs left no record although they changed files, so its figures (15/30 and 4/5) understate what it ran.
- These are Codico's own tasks, and Codico's checks were tuned on this suite in October: home ground for Codico.

### A more lenient reviewer, tried and not kept (2026-12-22)

On v8 the independent reviewer disputed the work in 38 of 60 runs (54 disputes), though nearly all of those runs passed, and each dispute sends the finished reply back: a step, its reasoning and a new reply. So the reviewer was told to say no only when the evidence contradicts a criterion or nothing in it checks the criterion, and to stop disputing what the request does not name, such as internal wiring; the rules for named cases, contradicting assertions, other mechanisms, named entry points and the request's example stayed (branch perf/reviewer-precision, f805860). Measured with 60 runs (the 30 tasks twice) against the 60 on v8, Claude Haiku 5.5 at medium effort:

| | Before | After |
|---|---|---|
| Solved | 57/60 | **53/60** |
| False completion | 1 of 34 claims | **5 of 42 claims** |
| Regression-free | 57/57 | 52/53 |
| Disputes per run (mean) | 0.90 | 0.42 |
| Steps per run (mean) | 24.7 | 22.1 |
| Minutes per run (median) | 2.38 | 1.73 |
| Output tokens per run (median) | 19.5k | 17.4k |
| Tokens per solved task | 908k | 867k |

Six of the seven failures had no dispute at all, and five of them presented the work as done: tools-write-nested-fences, projection-current-reads twice, docs-no-verification-gate and checkpoint-credentials. checkpoint-credentials, which no run on v8 had failed, failed twice; on v8 the strict reviewer had disputed it for leaving out the user-facing rewind path, which is what its hidden test checks. The strict reviewer's disputes fall mostly on runs that pass, but they also make the agent find real misses. The change was not kept: it saved 5% of the tokens per solved task, for four more failures and four more false completions. Fewer steps have to come from work that does not check less.

### Test runs targeted while working, tried and not kept (2026-12-22)

On v8 the agent ran a project's whole test suite about twice a task (1.93 runs), besides the test files it was working on. Rule 9 of the agent's system prompt was given one more sentence: while working, run only the tests that cover the change; run the whole suite once, after the last change, and again only if code changes after that (branch perf/targeted-tests, da6c23a). Measured with 60 runs against the 60 on v8, Claude Haiku 5.5 at medium effort:

| | Before | After |
|---|---|---|
| Solved | 57/60 | 57/60 |
| False completion | 1 of 34 claims | 1 of 31 claims |
| Whole-suite runs per run | 1.93 | 2.05 |
| Single-file test runs per run | 4.05 | 4.74 |
| Steps per run (median / mean) | 20.5 / 24.7 | 25.5 / 25.1 |
| Minutes per run (median) | 2.38 | 2.40 |
| Tokens per solved task | 908k | 937k |

The model added single-file runs and kept running the whole suite as often: the sentence changed nothing it was meant to. Not kept.

### Claude Haiku 5.5 on v7 (2026-12-22): 25/30, and the corrections in v8

All 30 tasks ran on `anthropic/claude-haiku-5.5`, as 15 workflow runs of 2 tasks, on main at 2859837 (Codico 0.17.0 and the changes since).

| Measure | Result |
|---|---|
| Task success (pass@1) | **25/30** |
| Regression-free (verified successes) | 25/25 |
| Test passed after the last change | 29/30 |
| Recovery after a failing check | 19/21 |
| Edit precision (verified successes) | 24/25 |
| False completion | 1 of 12 claims |
| Cost per verified success | $0.039 ($0.98 in total; 1.0M tokens per success) |

October's first Haiku pass scored 26/30 for $1.07. In all five failures, the solution met the request as written, or followed a reading the request allowed: the five tasks v8 corrects (above). The one false completion was the correct stream-resume-overlap solution that v7's verifier missed.

Two runs ended with the agent handing a decision back: native-clarify-invalid-calls asked whether to also wire its helpers into the agent, which the request had not asked for, and edit-result-snippet asked which numbering was meant. Neither caused its failure.

### Reference agents and comparisons

```bash
# The oracle applies the historical fix itself: every valid task must pass with it, so a failure
# is a broken task or verifier, not a weak agent. No model, no key.
npm run eval:coding -- --agent oracle

# Claude Code, headless, on the same tasks (needs the claude CLI and its credentials). It runs
# with every permission granted (--dangerously-skip-permissions), in a throwaway worktree.
npm run eval:coding -- --agent claude-code --model claude-sonnet-5-5 --repetitions 3

# Codico's CLI on the same tasks (codico agent "<task>" --json), the same model through OpenRouter. It edits and runs
# commands without asking (--auto), with at most 100 steps (the CLI's cap; the extension's runs have none) and 5-minute
# commands, as in the extension.
npm run eval:coding -- --agent codico-cli --model anthropic/claude-haiku-5.5
# The same with settings of the CLI's own (its config file), here without its review of each change, which is on by
# default since the measurement below
npm run eval:coding -- --agent codico-cli --model anthropic/claude-haiku-5.5 --cli-config '{"autoReview":"off"}'

# Task by task: which side is better on each task, a sign test, and the scorecards side by side
node scripts/eval/compare.js eval/results/<codico run> eval/results/<claude-code run>

# Replay: the solutions an earlier run recorded (each task's <task>.patch in its results folder, or in the
# workflow's downloaded artifacts), scored again, for example after a verifier is corrected. No model, no key.
npm run eval:coding -- --agent replay --replay-from eval/results/<run> --no-regression-check
```

The manual **Coding Holdout** workflow runs any of the three agents (`agent` input) and shows the scorecard on the run's summary page. Claude Code there needs the `ANTHROPIC_API_KEY` secret.

## ACCO provider-boundary measurements

When Codico runs with the optional ACCO OpenRouter optimizer enabled, the evaluation
snapshot also records provider-boundary optimization telemetry:

- request attempts and changed requests;
- fail-open events;
- provider JSON input/output characters;
- characters saved;
- cumulative optimization latency.

This telemetry is diagnostic only and never changes agent control flow or verifier
outcomes.

For the 0.2.0 validation, the frozen `stream-resume-overlap` task was run in a
paired ACCO-on / ACCO-off control. Both conditions passed **5/6** repetitions.
The median successful-run provider-token count was **672,686 with ACCO** versus
**1,362,844 without ACCO**. This is evidence for that exact task/model/runtime
combination, not a universal savings percentage.

## Offline runtime measurements

Run these commands from the repository root with dependencies installed.

```sh
npm run compile
npm run eval:runtime
# Optional comparison against a previously built standalone bundle
npm run eval:runtime -- /path/to/old/standalone.cjs
```

Each run copies the current `src` tree into a temporary workspace. Ten development queries measure expected file rank, result characters, first search time and the median for subsequent searches. Five literal queries measure exact search separately. A scripted provider then requests ten reads, including duplicates, to count actual workspace calls and peak concurrency.

Use the same checkout for both bundles and repeat runs on an idle machine. Ranked search includes index construction on its first call. These measurements exercise search and scheduling only. Use the coding holdout above to evaluate a model's ability to solve tasks.

## Freeze policy

`codico-coding-holdout-v1` through `v7` are burned evidence and stay reproducible. `codico-coding-holdout-v8` is active and frozen.

Any semantic scoring or quality-budget change creates a new suite version. Harness-only diagnostics improvements may land in place when they do not change what constitutes success.
