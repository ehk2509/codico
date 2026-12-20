# Codico standalone CLI (Windows / macOS / Linux)

Codico's native CLI runs directly in **Node.js 20+**; it does **not** start VS Code, Electron, or a Linux display server. The original `codico run` and `codico automate` commands still use the editor-backed headless system and are unchanged.

## Install and start

```sh
npm install -g codico_cli   # Node.js 20 or later; installs the `codico` command
codico                      # opens the interactive terminal in the current folder
```

To run it from a clone of this repository instead:

```sh
npm ci
npm run compile
npm link          # makes the `codico` command available
```

On Windows PowerShell with script execution disabled (the default), `codico` may fail with "running scripts is disabled": delete `%APPDATA%\npm\codico.ps1` so PowerShell uses `codico.cmd` instead, or run `node bin/codico.js` directly.

`codico doctor` checks Node, the selected model, provider keys, git, ripgrep and browser support, and says how to fix what is missing.

## Models

| Model ID | Where it runs | Needs |
| --- | --- | --- |
| `ollama/<name>` | Ollama at `http://localhost:11434` | the model pulled (`ollama pull <name>`) |
| `ollama/<name>` + `--ollama-url <url>` | any local OpenAI-compatible server (llama.cpp, LM Studio, vLLM, Strata…) | the server running; Codico calls `<url>/v1/chat/completions` and lists models from `/v1/models` |
| `direct:<provider>/<model>` | Anthropic, OpenAI, Google, Groq, DeepSeek, Mistral, xAI, Cerebras | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY` or `CEREBRAS_API_KEY` |
| OpenRouter ID (e.g. `anthropic/claude-sonnet-4.5`) | OpenRouter | `OPENROUTER_API_KEY` |
| `claude-code/<sonnet\|opus\|haiku>`, `chatgpt/<model>` | your Claude Code or Codex login | the `claude` or `codex` command installed |

Save a default so a plain `codico` uses it:

```sh
codico config set model ollama/qwen3:14b
codico config set ollamaUrl http://127.0.0.1:8092   # only for a non-default local server
```

Precedence: `--model` / `--ollama-url` flags, then `CODICO_MODEL`, then `~/.codico/config.json`. The config file is user-level only on purpose: a file in a repository could otherwise send your code to a model or endpoint of the repository's choosing.

If the selected model cannot be used when a chat starts (not pulled, server not running, key missing), Codico says why in plain words, lists the models this computer can use and saves your pick. If a turn later fails because of the model, it offers another model and retries the request.

## Modes

Before each chat session Codico asks how it should work in the folder; the folder's last choice is pre-selected, so Enter keeps it. Shift+Tab cycles the modes at the prompt (**Ask → Plan → Agent → Auto**), `/mode` opens the menu, and the current mode is shown before the prompt (`agent ❯`).

| Mode | What Codico does |
| --- | --- |
| **Ask** (`--ask`) | Reads and searches your code and answers questions. Cannot change files or run commands. |
| **Plan** (`--plan`) | Read-only, enforced whatever mode you came from. Writes a numbered plan naming the files affected, then asks **"Carry out this plan?"**: *Yes, with Agent*, *Yes, with Auto*, or *keep planning*, in which case your next message revises the plan. `/plan <task>` does the same from any mode. |
| **Agent** | Edits files and runs commands, asking before each one. |
| **Auto** (`--auto`) | Agent without approvals. A warning is shown when it is turned on; use it only in folders you trust. |

Flags skip the startup question. `--allow-edits` (edit files, no commands) and `--allow-commands` remain available, mainly for scripts. Folder choices are kept in `~/.codico/workspaces.json`.

## Using the terminal

Answers stream live with Markdown rendering. Each tool call is one line with a short result:

```
● Write(index.html)
  ⎿  Wrote index.html (6265 bytes)
● Bash(npm test)
  ⎿  Exited with code 1
     ✖ todos survive a restart
✓ Done · 18.4s · 7 tools · 10.8k in · 1.3k out
```

**Approvals** show the change as a colored diff and take one key: **Enter** (or `y`) approves, **Esc** (or `n`) denies, `a` approves that kind of action for the rest of the session. Only keys pressed after the approval appears count, so text typed while Codico works can never approve anything.

| Input | Effect |
| --- | --- |
| plain text | Ask for what you want: "add tests for utils.ts", "why does the build fail?" |
| `@path/file.ts`, `@path/file.ts:10-40` | Attach a file (read through the same workspace guard as the tools) |
| `!git status` | Run a command yourself; its output is shared with your next message |
| `/` | Open the command menu |
| line ending in `\` | Continue the prompt on the next line |
| Tab | Complete `/commands`, project skills, `@agents` and file paths |
| Shift+Tab | Switch mode |
| typing during a turn | Message Codico while it works (see below); `!command` runs at once |
| Esc | Stop the turn (when the box is empty) |
| Ctrl+C | Interrupt the turn; at an empty prompt, press twice to quit (`exit` also quits) |

When a reply reaches the model's output limit, Codico runs none of its tool calls (one may be unfinished) and asks the model to continue in smaller steps; after three cut-offs in a row it stops and says so. While the model thinks, the spinner shows the last words of its thinking when the model shares them.

**Typing.** Ctrl+J (or Alt+Enter, or `\` then Enter) starts a new line in the message, and the box grows to show it; ↑↓
move between its lines, then through history. Pasted text stays one message. Typing `/` lists the matching commands
under the box and `@` the matching files and agents: ↑↓ to choose, Tab or Enter to take one, Esc to hide the list. `?` in
the empty box lists every shortcut. Ctrl+O shows full tool output, Ctrl+L clears the screen, Ctrl+D quits.

**The status line** under the box shows the mode and the keys that apply now; on the right, how full the model's context
window is (`context 34%`), the model and the git branch. File changes appear in the transcript as diffs (`Updated app.js
· +1 −1` and the changed lines), tables as aligned grids. The terminal tab's title says what Codico is doing, Windows
Terminal shows progress on the tab, and `codico config set notify true` rings the bell when a long task ends or an
approval waits.

**The input box** stays pinned to the bottom of the terminal, as in Claude Code: the spinner above it, the mode and the keys you can press below it, and everything Codico prints scrolling above. You can type at any time, including while Codico works. Enter sends the message, and Codico reads it at its next step (if the turn ends first, it runs as the next request). `!command` runs at once and Codico sees its output; `/commands` run when the turn ends. Esc, or Ctrl+C on an empty box, stops the turn (Ctrl+C first clears what you typed). If an approval comes up, it takes the keyboard and your draft comes back afterwards.

When a task needs more than its step budget (50 model requests per turn by default; `--max-steps`, or `codico config set maxSteps`), Codico asks **"Keep going?"**: Enter continues where it stopped, Esc stops.

`--effort low|medium|high` (or `codico config set effort high`) sets how hard models that reason think before they answer: Claude, OpenAI's reasoning models, Gemini, DeepSeek and local thinking models. `medium` is the default; `high` suits hard bugs and design work, `low` quick questions.

On Windows, commands run in `cmd.exe`; the model is told so, and output in the console's code page (accented messages from `cmd.exe` and `dir`) is decoded correctly.

### Commands

| Command | Does |
| --- | --- |
| `/model [id]` | Choose the model from a list (or set it by ID); keeps the conversation and saves it as the default |
| `/mode [ask\|plan\|agent\|auto]` | Switch mode |
| `/plan <task>` | Plan read-only, then approve the plan to carry it out |
| `/review <task>` | Review code for bugs and risks |
| `/diff` | Show uncommitted changes and untracked files (git) |
| `/init` | Write an `AGENTS.md` that explains the project to agents (needs Agent) |
| `/new`, `/clear` | Start a new conversation |
| `/sessions`, `/resume [id-prefix\|last]` | List or reopen saved conversations (`codico -c` continues the latest) |
| `/undo` | Put files back as they were before the last request (again: the one before) |
| `/redo` | Take back the last `/undo` |
| `/checkpoints` | Go back to before any earlier request of the session |
| `/compact` | Summarise the conversation into a new session to free up context |
| `/status`, `/cost` | Model, mode, session, token use and cost (when the provider reports it) |
| `/skills`, `/mcp` | Project agents and skills; connected MCP tools |
| `/verbose` | Show or hide full tool output (also `--verbose`) |
| `/help`, `/exit` | Short help; quit |

### Undo and checkpoints

Before each request that may change files (Agent and Auto modes), Codico records the folder in a git repository of its
own under `~/.codico/checkpoints` (your project's `.git` is never read or written; git must be installed). `/undo` lists
the files that changed since, asks, and puts them back: files the request created are deleted, deleted files come back,
changed files are reverted. `/undo` again goes one request further back, `/checkpoints` picks any point of the session,
and `/redo` takes the last undo back. Codico is told what was undone, so it does not rely on changes that are gone.
Checkpoints older than a week are removed.

### Attaching files and images

`@path/file.ts` (or `@path/file.ts:10-40`) attaches a file's text. `@screenshot.png` (png, jpg, gif, webp, up to 5 MB)
attaches the image itself, for models that can see images.

### One-shot runs and scripts

```sh
codico agent "Review package.json"
codico agent "Fix the failing tests" --auto
codico agent "Plan the migration to ESM" --plan
codico agent "Summarise src/" --json          # JSONL events, ending with a run_result line
git diff | codico "Review these changes"      # piped input is the material for the task
echo "Explain src/app.ts" | codico            # or the task itself
git diff | codico "Explain" | codico "Write a commit message for this explanation"
```

When stdout is not a terminal, `codico agent` prints plain text, and `--json` output has no streaming `delta` events.
With `--json` the last line is a `run_result`: `ok`, the final answer (`text`), `error`, `durationMs`, the model, the
session, the verification status and the token use (and `costUsd` when the provider reports it). Colors follow
`NO_COLOR`, `FORCE_COLOR` and `--no-color`. Piped input is read when standard input is a pipe or a file; `--no-stdin`
skips it (for a CI runner that leaves standard input open).

| Option | Effect |
| --- | --- |
| `--timeout <seconds>` | Stop the task after this long (it ends as failed, saying so) |
| `--system <text>` | Add instructions to the system prompt |
| `--compaction <auto\|off>` | Summarise long conversations to fit the model's window (default `auto`), or never |
| `--allow-hooks` | Run the project's hooks without asking about each |
| `--worktree` | Work in a new git worktree of the repository (under `~/.codico/worktrees`), so your checkout stays as it is; commit there, or remove it with `git worktree remove` |
| `--background` | With `codico agent`: start the task as a background job and return at once |

### Background jobs and schedules

```sh
codico agent "Update the dependencies and run the tests" --auto --background
codico jobs                     # running and finished jobs
codico jobs show <id>           # what a job did and answered
codico jobs stop <id>

codico schedule add "0 9 * * 1-5" "Summarise yesterday's commits" --allow-commands --yes
codico schedule list
codico schedule remove <id>
codico schedule run             # the scheduler: keep it running (a terminal, or started at login)
```

A job runs this same command line without a person, logging to `~/.codico/jobs`: it may change files or run commands
only with the permission options it was given (`--auto`, or `--allow-edits`/`--allow-commands` with `--yes`); otherwise
it reads and answers. Schedules use the five cron fields (minute, hour, day of month, month, day of week; `*`, lists,
ranges and steps) and run as jobs while `codico schedule run` is running.

### Saved conversations

```sh
codico history                  # this folder's conversations, newest first (--json, --limit n)
codico history show <id>
codico history export <id> -o review.html     # or a .md name for Markdown
codico history rename <id> "Login page"
codico history delete <id>
codico --resume <id>            # continue one; codico -c continues the latest
```

An id can be shortened to its first characters.

### API keys, local models, MCP servers and skills

```sh
codico auth                     # choose a provider and type its key (hidden); saved in ~/.codico/credentials.json
codico auth set deepseek <key>  ·  codico auth list  ·  codico auth remove deepseek

codico local                    # models on the local server (Ollama, or any OpenAI-compatible server)
codico local pull qwen2.5-coder:7b    # download into Ollama, with progress
codico local use qwen2.5-coder:7b     # make it the default model
codico local rm qwen2.5-coder:7b

codico mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
codico mcp add docs https://example.com/mcp --header "Authorization: Bearer ${DOCS_TOKEN}"
codico mcp list  ·  codico mcp remove files

codico skill add owner/repo     # every folder with a SKILL.md in that repository (--global: for every project)
codico skill list  ·  codico skill remove <name>

codico update                   # the latest npm release, or pull and rebuild a git checkout
```

Saved keys are used when the environment has none (an environment variable wins). The key file is readable only by
you. MCP servers can be local commands (stdio) or remote URLs (streamable HTTP; `${VARIABLE}` in a header is read from
the environment); they start only with `--allow-mcp`, and each start and tool call asks first. Skills are instructions
the agent reads: look through what you install.

### Instructions, rules and hooks

Codico reads `AGENTS.md` and `.codico/instructions.md`, the rule files other AI coding tools keep in a project
(`.cursorrules`, `.windsurfrules`, `.github/copilot-instructions.md`), every `.md` file in `.codico/rules/`, and for every
project `~/.codico/AGENTS.md` and `~/.codico/rules/`. A rule file can apply only to some files:

```markdown
---
paths: ["src/api/**", "*.sql"]
---
Validate every request body before using it.
```

Such a rule joins the instructions once the conversation reads, changes or mentions a matching file. Project rules come
after global ones, so they win a conflict.

Hooks are commands a project runs around the agent's edits and commands, declared in `.codico/hooks.json` (the same
file the editor extension uses): `beforeEdit` and `beforeCommand` can refuse (a non-zero exit), `afterEdit` and
`afterCommand` report back to the agent (a formatter, a linter). A cloned project could put any command there, so each
hook runs only once you allowed it: asked once per hook in the terminal (remembered for the folder, even in Auto mode),
or all of them with `--allow-hooks`. Without a terminal or that option, hooks do not run.

`codico config list|get|set|unset` manages `~/.codico/config.json` (`model`, `ollamaUrl`, `maxSteps`, `effort`, `verbose`); `codico --version` prints the version.

## How the agent works on a change

- Ask about a concept or identifier with `search_code`. The CLI ranks code by query terms and definitions, then shows source ranges, importers and possible tests. Test suggestions come from imports and file names. They do not prove coverage. Use `search_files` for exact text or a regular expression.
- `search_files` and `find_files` use [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) when it is installed: they are fast in large projects and leave out what `.gitignore` lists, like the editor's search. Without it, a built-in search looks at up to 100,000 files and folders and says when it stopped before the end. A glob without a folder (`*.ts`) matches in every folder, and `*.{ts,tsx}` picks either. Secrets (`.env*`, `.npmrc`, `.ssh`…), `.codicoignore` and `.copilotignore` stay excluded either way, and an `rg` inside the project is never used.
- The first ranked search builds an in-memory index. Further searches check for changes and reuse unchanged files. The index covers up to 5,000 files, 200,000 bytes per file and 30 million characters in total. Large or generated files can be absent.
- The agent can show a checklist for multi-step work. It runs up to four independent read tools together and shares duplicate results within a read batch. Writes, commands and approval prompts run in sequence. Repeated identical calls are limited.
- With a known context window, the agent budgets roughly 35% for tool output. It trims oversized results in the request sent to the model. Saved sessions keep up to 300 messages and skip incomplete tool exchanges at the start.

### How to interpret verification

After a successful code change through `write_file` or `edit_file`, the agent tracks recognized checks in that turn. A new edit invalidates older passes. If commands are allowed and the model tries to finish early, Codico can ask it to verify the change or repair a failure, once per status within the step limit. A declined check suppresses further reminders. Command permissions still apply.

The SDK exposes `agent.lastVerification` and a `verification` event. In `--json` output, read the event's `report.status`, `files`, `checks` and `note`.

| Status | Meaning |
| --- | --- |
| `passed` | Recognized checks passed after the latest edit. Look for a check of kind `test` to distinguish a test run from a build or type check. |
| `failed` | A check failed on the latest edit. A one-shot CLI run exits with code 1. |
| `unverified` | Evidence is missing or inconclusive. This includes a previously failing check that has yet to pass on the new edit. |

A zero exit code alone does not establish test coverage. For automation that requires tests, require a passing report with a passing test check. The tracker cannot infer every change made through shell commands or external tools. It skips documentation-only edits and resets for each new request.

## Permissions and security

In Ask and Plan the model is not given any tool that changes files or runs commands. In Agent, every edit and command needs your approval. In Auto and with `--yes`, approvals are skipped. In CI and other non-interactive runs, modifications are denied unless you combine a permission flag (`--allow-edits`, `--allow-commands`) with `--yes`, or use `--auto`.

In every mode, the standalone host prevents workspace path traversal, denies access to `.git`, `.env*` and other protected locations, honors `.codicoignore` and `.copilotignore` (reloaded before workspace tools run), rejects symlink traversal, and truncates tool output. Shell commands still have the operating-system rights of the user running Codico and are **not** fully sandboxed: use Auto and `--yes` only in folders and environments you trust.

## Cross-platform tests

CI already runs the main Node.js suite on `ubuntu-latest`, `windows-latest` and `macos-latest`; the standalone tests are added to that suite. No platform-specific shell scripts are needed for installation or invocation. Terminal commands are launched with Codico's existing `terminalProcess` implementation, which uses the appropriate Windows or POSIX shell.

## Additional standalone capabilities

The current implementation includes workspace-scoped persistent sessions (`--resume last`, `/sessions`, `/resume`, `/new`),
project instructions (`AGENTS.md`, `.codico/instructions.md`), project agents and skills,
approval-gated MCP servers (`--allow-mcp`), approval-gated external web fetch and search (`--allow-web`),
Playwright browser tools (`--allow-browser`), project memory (`remember`), read-only delegated subagents,
lexical symbol search, local TypeScript diagnostics, and authenticated Claude Code / Codex provider modes.

The npm package `codico_cli` (source in `packages/cli`) provides an independent `codico` executable and Node.js SDK.
Build a local tarball with `npm run package:cli`; publishing to the npm registry requires a separate release.
The packaged CLI also accepts `codico run` as a standalone one-shot alias; the repository's original
`codico run` and `codico automate` remain editor-backed for backward compatibility.

CLI sessions persist to `~/.codico/sessions` in workspace-specific private directories. Use `--no-session`
to opt out. External tools and MCP subprocesses execute with the current user's operating-system rights.
All potentially mutating actions require an explicit opt-in and approval, except that `--yes` bypasses
individual approvals for enabled tools; do not use it on untrusted workspaces or hosts.

**Remaining gaps:** The standalone CLI does not replicate VS Code's interactive debugger, full LSP
references/hover, teams of agents working in parallel worktrees (`--worktree` gives one run its own worktree),
command sandboxing, chat-app connectors, or the editor-backed automation watcher (`codico schedule` covers
timed tasks). Images attached with `@` reach only models that accept images. The CLI's `lsp_symbol` uses lexical fallback rather than a language
server. Therefore, this is not complete VS Code feature parity.

For browser automation, private-network and localhost navigation are disabled by default. Pass `--allow-browser --browser-local` only for trusted local development servers; browser interactions still require approval.
