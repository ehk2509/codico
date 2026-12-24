# Changelog

All notable changes to Codico will be documented in this file.

## 0.19.2 - 2026-12-24

### Fixed

- **A reply that writes the same tool call over and over is read no further.** A model without native tools does not stop after its calls, and one waiting for a result may write the same call again and again: Claude Opus, through Codico's Claude Code provider, wrote `list_directory .` 299 times in one reply. Codico read all of it, ran the listing once and sent its result back 299 times. Codico now stops reading such a reply at the third time it writes the same call with nothing in between that may change what the call returns, or at its 26th call, and stops the model (a `claude` process ends there). It runs what it read and tells the model why. The extension's classic loop, used by Plan, Ask and team modes, stops at the fourth time, as its loop guard did, and now also reads no further and says no line back for each call after it. A subagent runs each call of a reply once, and 25 calls at most.
- **Standalone CLI: an absolute path inside the workspace is accepted**, as the extension already did. Models often write the project's own absolute path; it was refused ("Absolute paths are not allowed"), and the model could go on as if the file were missing. A path outside the workspace is still refused.

## 0.19.1 - 2026-12-23

### Fixed

- **Tool calls written by a model without native tools run, whatever the model.** Such a model writes its calls in the form it was trained on: Claude through Codico's Claude Code provider, or a local model without tool support. Codico read only its own fences and Qwen's XML, so other calls were shown as text and never ran, and the model went on as if they had returned nothing ("the workspace looks empty"). Codico now also reads:
  - Claude's `<invoke name="…"><parameter name="…">` elements, with or without `<function_calls>`;
  - JSON calls (`{"name": …, "arguments": …}`, OpenAI's function objects, lists of calls), alone on their line, in a fence, or after Llama's `<|python_tag|>`, Mistral's `[TOOL_CALLS]` or `<functioncall>`;
  - DeepSeek's call tokens, Mistral's `[TOOL_CALLS]name[ARGS]`, gpt-oss's `to=functions.name … <|message|>`, and ReAct's `Action:` / `Action Input:`;
  - GLM's `<arg_key>`/`<arg_value>` and Llama's `<function=name>{…}`;
  - calls written as Python (`read_file(filepath="a.ts")`, in a `tool_code` fence or on a line of their own), as Gemma and xLAM write them.

  A call is read only where a call can stand and only when it names one of Codico's tools, so JSON, code or an example in an answer is never run. This holds in the CLI, the extension and subagents.
- **The CLI shows a reply only up to its first written tool call.** It shows none of the call, in any form, nor what the model wrote after its last call in the same reply, which it wrote before seeing any result. That text is also left out of the conversation, in the CLI and in subagents.

## 0.19.0 - 2026-12-23

### Fixed

- Standalone CLI, `/team`: an agent's work kept as a patch when the team closed could come out empty. The agent's files were being counted at the same moment, and the two took each other's lock on the copy; a copy's git work now runs one piece at a time.
- Standalone CLI: a tool call whose arguments are not valid JSON no longer ends the request. The model is told what it sent and sends the call again (twice a request); before, the whole task stopped with "returned malformed native tool arguments".

### Changed

- VS Code: **requests run on a lean agent engine by default** (`codico.agentEngine: lean`): the CLI's agent loop, with its review of each change against the request, instead of the extension's own. On Codico's coding eval (Claude Haiku 5.5, 60 runs each) it solved 58 of 60 tasks against 57 with the classic loop, in 1.7 minutes per task instead of 2.4, with 636k tokens and $0.025 per solved task instead of 908k and $0.036. It works with the extension's own tools, as the classic loop does: approval cards (the user's own version of a change included), undo, files as the editor has them, unsaved changes included, the terminal and its remembered approvals, project hooks, the command sandbox, the app and the browser that checks it, the debugger, web search and MCP servers. A message typed while it works joins the task at its next step, and `codico.taskTokenBudget` pauses it as it does the classic loop. A thread is taken up as it is: after a rewind, an edited or regenerated message, or a turn on the classic loop, the agent starts again from the thread's requests and replies. `codico.agentEngine: classic` brings the extension's own loop back, with its acceptance criteria and independent review; Plan, Ask, edit-proposal and team modes keep it. On lean, `codico.maxIterations` caps a request at 100 steps at most.

## 0.18.0 - 2026-12-22

### Added

- **Web search with SearXNG**, a free search engine you run yourself: `codico config set searxngUrl http://localhost:8888` in the CLI, `codico.webSearch: searxng` with `codico.searxngUrl` in VS Code. In the CLI, `webSearch` chooses the engine; on `auto`, a search goes to your SearXNG if set, else Brave with a key, else DuckDuckGo. When DuckDuckGo declines a search, Codico points to SearXNG.
- Standalone CLI, **`/web`**: turn web search and page reading on or off during a conversation (`/web on`, `/web off`), without restarting with `--allow-web`. `/status` says where searches go.

### Changed

- Standalone CLI: **each change is reviewed by default** (`autoReview` is now on unless set to `off`). After a request that changed code, the reviewer model (`reviewerModel`, or the main one) reads the whole change and Codico fixes what it finds. On Codico's coding eval (Claude Haiku 5.5, 60 runs each) it cut the answers that presented unfinished work as done from 4 of 50 to 1 of 40, and solved 58 of 60 tasks instead of 56, for about twice the requests and time. `codico config set autoReview off` turns it off. The SDK still reviews only when given `autoReview`.

### Fixed

- Standalone CLI: a test or build that ran in the sandbox (Auto mode, where the sandbox is available, such as Linux with bubblewrap) counted as one that did not finish, so after each edit the agent was told its passing check had failed and did the work again. It now counts with its exit code; a command that timed out or was stopped still did not finish.

## 0.17.0 - 2026-12-22

### Added

- Standalone CLI, **checking a web app**: the `app` tool starts the project's dev server in the background, waits until it answers, keeps it running, and gives its log or stops it; `python3 -m http.server` no longer blocks a request. Browser steps report the console errors and uncaught exceptions of the page and answer its dialogs (`dialog`: the text for a `prompt()`, `true` for a `confirm()`). `browser_expect` checks the page and counts as verifying the change.
- Standalone CLI, **desktop control** (`--allow-desktop`): the agent reads the windows of other applications and uses their controls through the system's accessibility interface (AT-SPI on Linux, also under Wayland; System Events on macOS; UI Automation on Windows). It works by what the controls are and what they are called, not by pixels, so it also works with models that read only text. It lists windows, reads one (each element with a path, its role, name, value, states and actions), clicks, types into a field, focuses and toggles, and starts the program under test with accessibility on, ending it when Codico ends. Each step is asked first; starting a program is always asked. `codico doctor` says whether it works here.

### Fixed

- Standalone CLI: a test script known by its name at the top of the project (`node test.js`, `python3 test.py`, `./test.sh`, `node run-tests.js`) counts as a check, so a passing run no longer leaves "No successful project check was observed".

## 0.16.0 - 2026-12-22

### Added

- Standalone CLI, **language servers**: where one is installed (TypeScript and JavaScript, Python, Go, Rust, C and C++), the agent finds where a symbol is defined and used, reads its type, outlines a file and renames a symbol across files (the `lsp` tool). Each of its edits comes back with the errors the server then sees in that file and in the files the change broke, so it fixes them in the same request; the transcript adds them to the change (`· 1 error`). TypeScript 7's own server (`tsc --lsp`) works too. A server is found on your PATH, never in the project, and asked for once a session (`codico config set languageServers ask|auto|off`); `codico doctor` says how to install one for the project's languages.
- Standalone CLI, **a review of each change** (`codico config set autoReview on`): after a request that changed code, the reviewer model reads the request, the answer, the checks and the whole change. The problems it finds go back to Codico to fix, a last review says what is left, and the answer ends with it. The SDK takes `autoReview: { model, rounds }`.
- Standalone CLI, **a sandbox for commands nobody approved**: in Auto mode, with `--yes`, for always-allowed commands and for agents that work without asking, a command runs in the operating system's sandbox (bubblewrap on Linux, the built-in one on macOS). It writes only in the project, package caches and temporary folders, and cannot read `~/.ssh` and other folders with keys. A command approved on its card runs as before. `codico config set sandbox always|off`, `sandboxNetwork` and `sandboxWritable` change it; `codico doctor` and `/status` say what applies.
- Standalone CLI, **budgets**: `tokenBudget` for one request, `costBudget` for a session and `agentTokenBudget` for each agent of `/team`. Codico stops at a budget and asks whether to keep going.
- Standalone CLI, **`/timeline`**: what each request did, in time. It shows when each request was sent, how long it took and its tokens, and each step with when it started, how long it ran and a bar along the request, plus reviews, passed checks and model switches. Enter opens a step's output, and `r` goes back to before a request. The timeline is saved with the conversation, and `codico history replay <id>` plays a conversation again as it happened, faster.
- Standalone CLI, **diagrams in answers**: a Mermaid flowchart or sequence diagram in an answer is drawn in the terminal, with boxes, arrows and the words on them. This works in the transcript, the conversation view and replays, and needs no browser and no network. One that cannot be drawn shows as its code.
- Standalone CLI, **local models that suit the computer**:
  - `codico local recommend` looks at the memory and the graphics cards (NVIDIA, AMD, Intel, Apple's shared memory, Windows). It lists the models for code that run fast on the graphics card or slower on the processor, marks the one to start with, and names those too large.
  - `codico local bench` measures a model's loading, how much of it is on the graphics card, its reading and writing speed, and whether it calls tools.
  - The first-run setup offers these models when Ollama has none, and `codico doctor` names the one that suits the computer.
- Standalone CLI, **`codico setup`**: choose how Codico runs (an API key, a free local model, a Claude Code or Codex login, another server) at any time, not only on the first run.
- Standalone CLI, **visual regressions**: with the browser, `browser_screenshot` with a `baseline` name saves the look of a page (or one element) as `.codico/visual/<name>.png`, then compares later versions with it. The agent is told how much differs, in which areas and around which elements, with an image marking the differences; `update` takes the new look as the baseline.
- Standalone CLI, **a side panel of the width you want**: drag its edge with the mouse in the Standard and Advanced layouts, or `codico config set panelWidth 35` (percent). The width is kept.

### Changed

- Standalone CLI: in Auto mode and for always-allowed commands, commands now run in the sandbox where there is one. Turn it off with `codico config set sandbox off`.

## 0.15.0 - 2026-12-22

### Added

- Standalone CLI, **agents that work at the same time**: `/team <task>` lets Codico split a task and hand the parts to other agents (developers, testers, writers, explorers, reviewers). Each that writes works in a copy of the project of its own, uncommitted work included, made in Codico's checkpoint store, so the project's `.git` is not used. Its work comes in file by file, after approval: a conflict changes nothing and goes back to the agent with the conflicts marked, and `/undo` takes it back. Ctrl+G and `/agents` show each agent's steps and changes, and send it a message or stop it. The rows above the box and the side panel follow them. Work that never came in is kept as a patch. `codico agent --team` does the same in scripts. With `codico config set team auto`, Codico may start agents without being asked.
- Standalone CLI, **a model for each kind of work**: `/models` sets the models that plan, explore, develop, test, review, write documentation and summarise long conversations.
- Standalone CLI, **when a model fails**: when a model is down, overloaded, rate-limited, out of credit or refuses its key, Codico asks which model goes on with the request, or goes on with the next of a list by itself (`codico config set fallback auto`). Work on a local model never goes to a provider without asking.
- Standalone CLI, **find anything with Ctrl+P**: commands, settings, themes, modes, shortcuts, skills, favourite models and earlier conversations in one list that typing narrows. It opens while Codico works too.
- Standalone CLI, **the conversation in full screen**: Ctrl+F searches it. What you asked, the answers and every step are in one view that follows along; steps fold to a line, open with Enter and can be copied. Ctrl+O opens the latest step, also while a command runs.
- Standalone CLI, **changes in full screen**: `/diff` shows every file with line numbers and the changed words marked, in one column or two. `v` on an approval shows a proposed change the same way.
- Standalone CLI, **a wide layout**: `/layout` puts Codico's tasks, the changed files and the model's context in a panel beside the conversation (Standard), or every step with its time as well (Advanced). Files and steps open from the panel with the keyboard or a click, and it goes by itself in a narrow terminal. The default stays as it was; there, Ctrl+B or `/overview` shows the same in full screen.
- Standalone CLI, **themes**: `/theme` offers light, high-contrast, colour-blind friendly, amber, violet and plain colours, tried on as you choose. Without a choice, Codico takes the light one when the terminal's background is light. `codico config set accent` sets an accent of your own.
- Standalone CLI, **favourite models**: Tab in `/model` marks one with a star. Favourites and models used lately come first, and Alt+M switches between favourites. Local models show their size.
- Standalone CLI, **shortcuts of your own** with `/keys`, **`/settings`** to see and change every setting, and **`/copy`** for the latest answer or its code.

### Changed

- Standalone CLI: `/diff` opens in full screen; `/diff --print` puts it in the transcript, as before.
- Standalone CLI: the start says what runs and where in a few lines, once. Requests stand apart from what came before them, and lists line up.
- Standalone CLI: lists put what starts with the typed text first, and find a name by its letters in order (`snt55` for Claude Sonnet 5.5).

### Fixed

- Standalone CLI: when summarising a long conversation failed, it was tried again before each step of the request, at the cost of a model request each time. It is now tried again only once the conversation has grown well beyond that size.
- Standalone CLI, approvals: when an approval took the place of a full-screen view, an Enter meant for that view could approve it. An approval that takes over from a view or a menu now waits a moment before it takes keys.
- Standalone CLI, narrow terminals: text ran together or broke in the middle of a word below 80 columns. Notices now wrap at words, and hints shorten or move to the next line.
- Standalone CLI: Enter on `/mode`, typed in full, opened `/model`. A command that is typed in full now comes first.
- Standalone CLI: when Codico is ended from outside (the window closes), it gives the terminal back as it was.
- Standalone CLI: after Shift+Tab, a message was shown with the mode from before.

## 0.14.1 - 2026-12-21

### Fixed

- Standalone CLI: right after continuing a conversation, a request could go without its checkpoint, so `/undo` could not take it back, and `/diff` could say that the checkpoint was gone. Codico was still counting the earlier changes, and both need the same git index. They now take turns.

## 0.14.0 - 2026-12-21

### Added

- Standalone CLI, **live output**: while a command runs, the last lines it prints are shown above the box. The two-minute limit can be changed (`codico config set commandTimeout`, `--command-timeout`), and a command that reached it, or that you stopped, says so instead of "Exited with code 1".
- Standalone CLI, **always allow a command**: `a` on a command offers to stop asking about exactly this command, or about the same one with any arguments (`npm test *`), in this folder. A remembered command asks again when the request has read web, browser or MCP content. `/permissions` lists them, forgets them and adds new ones.
- Standalone CLI, **questions with answers to choose from**: when Codico asks you something, the answers are a menu, for one or several. In `codico agent` runs, where nobody can answer, the model is told to decide and to say what it assumed.
- Standalone CLI, **images from the clipboard**: Ctrl+V (or Alt+V) attaches a screenshot, and an image file can be dropped on the terminal from anywhere. When the model cannot see images, Codico says so and offers another.
- Standalone CLI, **`/effort`**: how hard the model thinks, during a conversation. The level now also reaches Claude Code and Codex logins, which always ran at medium.
- Standalone CLI, **Ctrl+R** searches what you typed before.
- Standalone CLI, **first run**: when no model is set up yet, Codico offers the ways to get one and carries each through: paste an API key (hidden, saved for you), download a free local model with Ollama, use your Claude Code or Codex login, or connect to another local server. `/model` has "Add an API key" and "Use another local server" too.
- Standalone CLI, **tool output in full**: Ctrl+O opens what commands printed, the files read and the diffs, in a view that scrolls.
- Standalone CLI: a mistyped command suggests the one that was probably meant.
- SDK: `toolOutput` events, `commandTimeoutSeconds` and `canAsk`.

### Changed

- Standalone CLI: `a` on a command used to allow every command for the session at once. It now opens a short menu, with that as the last choice.
- Standalone CLI: Ctrl+O used to switch full output on for later steps. That is `/verbose` now.
- The guide and the README of the npm package cover all of this, and link to the repository's new address.

### Fixed

- Standalone CLI: a message sent right after a reply, while Codico was still counting the changed files, was lost.
- Standalone CLI: a conversation too large to save (several big images) ended the chat. It is now saved without its images, and a conversation that cannot be saved goes on with a warning.
- Standalone CLI, approvals: a change was cut to its first 80 lines before it was shown, and the count of hidden lines was of those 80. A 200-line file said "61 more lines" with 180 hidden. The card now gives the real number, and `v` shows all of it. Pasted text can no longer answer an approval, and Ctrl+C on one denies it and stops Codico.
- Standalone CLI, models: the model list is searched by typing. Before, a digit chose an entry at once and saved it as the default. With an OpenRouter key, its models are listed.
- Standalone CLI: a question from the model showed its raw `<clarify>` block.
- Standalone CLI, attaching: `@Makefile` and other names without an extension, names with spaces, brackets or accents, and folders are attached (they were left out, often without a word). Files created since the start are suggested, and any part of a name finds a file. A file dropped on the terminal is attached instead of being taken for an unknown command.
- Standalone CLI, continuing a conversation shows its latest part again, and `/rewind`, `/undo` and `/diff` know what it changed before. `codico --resume` accepts the short id that `codico history` shows.
- Standalone CLI: `/undo` passes over requests that changed no file. Before, it stopped at the latest one.
- Standalone CLI: typing `/` shows that there are more commands and scrolls through them; only the first 8 could be reached.
- Standalone CLI: changing the size of the terminal draws the screen again cleanly, and Ctrl+Z gives the terminal back to the shell in order (`fg` returns).
- Standalone CLI: Esc hides the list of suggestions, as the guide says.
- Standalone CLI: choosing the last startup question with Enter no longer leaves an empty prompt line, and key hints no longer break in the middle of a word.
- SDK: `approve` receives the whole change in its description, not the first 80 lines.

## 0.13.2 - 2026-12-21

### Changed

- The README of the `codico_cli` npm package has a new layout and a picture of a session, and now covers the Node.js SDK (permissions, approvals, events), API keys in CI, continuing conversations, updating, and the PowerShell script error. Its links point to the repository's new address.
- The standalone CLI guide describes `--cwd`, `--mcp-config` and `--browser-path`.

### Fixed

- SDK types: `createCodicoAgent` accepts `review`, `effort`, `extraInstructions` and `compaction`, which already worked but were missing from the TypeScript types.

## 0.13.1 - 2026-12-21

### Fixed

- Standalone CLI, security: with **Read-only commands** approved in `/permissions` (new in 0.13.0, off by default), some commands that write files, run a program or print a secret were taken for read-only and ran without asking, for example with an escaped or shortened option or a wildcard. The check now lists the programs and options known to only look and asks about everything else. It also asks for links that lead out of the folder, files in `.codicoignore`, `git -C`, and programs the project brings.
- Standalone CLI: `codico --version` and `codico --help` no longer wait for piped input that stays open, as in some CI runners.

### Changed

- The README of the `codico_cli` npm package starts with what Codico does and how to install it.

## 0.13.0 - 2026-12-21

### Added

- Standalone CLI, more control over what Codico does:
  - **Approvals that say more than yes or no.** Tab denies a change or command and lets you type why (Codico reads the reason with the refusal and tries again); `e` changes it first: a file change opens in your editor and your version is written, a command goes into the box to edit and your version runs. Codico is told what you changed.
  - **`/rewind`** (or Esc twice in the empty box) goes back to before any request of the conversation: the files and the conversation, the conversation only, or the files only. The request comes back in the box to change and send again. `/checkpoints` now opens it.
  - **`/permissions`**: approve kinds of action without asking (file edits, read-only commands, all commands, MCP tools, browser actions, web pages), for the session or saved as the folder's default. Read-only commands (`git status`, `git diff`, `ls`, `grep`…) are recognised narrowly: anything that chains, redirects, expands, writes, runs another program, leaves the folder or names a secret still asks.
  - **`/rules`** lists the instruction and rule files, which apply now and for which file, and turns one off or on for the folder; the transcript says when a rule for some files starts to apply. **`/newrule`** turns a correction or a preference into a rule file, written by the model, saved for the project or for every project.
  - **A model for plans**: `/model plan`, `--plan-model` or `codico config set planModel` choose the model that writes plans; the main model carries them out. A plan can also be **saved as a file** (`.codico/plans/`) and carried out later with `/plan run`.
  - **`/mcp`** lists every server with its state and, for one, its tools and log, restart, start, turning it off for the folder, and **signing in** to remote servers that need it (OAuth with dynamic registration and PKCE in the browser; tokens kept privately and refreshed). Servers can be started from `/mcp` without `--allow-mcp`. `codico mcp login|logout <name>` does the same outside the chat.
- Standalone CLI, more visibility:
  - **What changed**: the status line counts this conversation's changes (`+12 −3`), a request that changed files ends with `N files changed · +a −r · /diff last · /undo`, and `/diff` shows the conversation's changes (`/diff last`: the last request's, `/diff git`: everything uncommitted; `--editor` opens them side by side in VS Code).
  - **The task list** stays pinned above the input box while Codico works (one line; Ctrl+T shows all of it); the transcript shows it in full once, then one line per update.
  - **Notifications**: with `notify` on, a desktop notification (and the bell) when an approval waits, a long task ends or a command has run for 30 seconds: the terminal's own where it has them, else a Windows toast, a macOS notification or `notify-send`.
  - **Clickable file paths** in the transcript open the file in VS Code (or the default app); `codico config set links vscode|file|off`.
  - **History**: `codico history search <words>`, favourites (`codico history star|unstar <id>`, `--starred`, listed first), and `/resume` filters as you type.

### Fixed

- Standalone CLI: a sign-in stopped while Codico was still registering kept waiting for the browser.

## 0.12.0 - 2026-12-20

### Added

- Standalone CLI: **checkpoints and undo.** Before each request that may change files, the folder is recorded in a git repository of Codico's own (the project's `.git` is untouched); `/undo` puts the files back as they were before the last request (asking first, listing them), `/checkpoints` goes back to any point of the session, `/redo` takes an undo back, and the agent is told what was undone.
- Standalone CLI: **piped input.** `git diff | codico "review this"` uses the piped text as material for the task; `echo "task" | codico` takes it as the task; runs can be chained. `--no-stdin` skips it.
- Standalone CLI: **images.** `@screenshot.png` attaches the image for models that see images.
- Standalone CLI: **background jobs and schedules.** `codico agent "…" --background` returns at once; `codico jobs` lists, shows and stops jobs. `codico schedule add "<cron>" "<task>"` with `codico schedule run` as the scheduler runs tasks on a schedule.
- Standalone CLI: **saved conversations.** `codico history` lists, shows, exports (HTML or Markdown), renames and deletes them; titles show what was asked.
- Standalone CLI: **MCP over HTTP** (streamable HTTP, with headers read from the environment) next to local servers, and `codico mcp add|list|remove` to manage `.mcp.json`.
- Standalone CLI: **`codico auth`** saves provider API keys privately (`~/.codico/credentials.json`, used when the environment has none); **`codico local`** lists, downloads (with progress), removes and selects local models; **`codico skill add owner/repo`** installs skills from a git repository, per project or `--global`; **`codico update`** updates an npm install or a git checkout.
- Standalone CLI: **rules and hooks.** The rule files of other AI coding tools, `.codico/rules/` and global `~/.codico/rules` and `~/.codico/AGENTS.md` are read; a rule with `paths:` applies once a matching file is touched. Project hooks (`.codico/hooks.json`) run around edits and commands once allowed (asked once per hook, or `--allow-hooks`).
- Standalone CLI: **options** `--timeout`, `--system` (extra instructions), `--compaction off`, `--worktree` (work in a new git worktree), and a final `run_result` line with `--json`. Delegated read-only helpers run in parallel. Cost is shown in the status line, the turn summary and `/cost` when the provider reports it.

- Standalone CLI, a complete terminal experience:
  - **Multi-line messages.** The input box grows as you type (long lines wrap instead of scrolling sideways). Ctrl+J, Alt+Enter or a backslash before Enter adds a new line; ↑↓ move between lines before they browse history. Pasted text stays one message, with bracketed paste where the terminal supports it and burst detection where it does not.
  - **Live suggestions.** Typing `/` lists the matching commands and project skills under the box, `@` the matching agents and files; ↑↓ choose, Tab or Enter take one, Esc hides them.
  - **A status line** with the mode and the keys that apply on the left; context-window use (from the model's real prompt size), the model and the git branch on the right, dropping the least useful parts when the line is short.
  - **File changes as diffs** in the transcript (`Updated app.js · +1 −1` and the changed lines); not repeated when an approval card has just shown them.
  - **Tables** in answers are drawn as aligned grids that fit the terminal; long lines in code blocks wrap inside the block.
  - **The terminal itself:** the tab title says what Codico is doing, Windows Terminal shows progress on the tab, and `codico config set notify true` rings the bell when a long task ends or an approval waits.
  - **Shortcuts:** `?` lists them; Ctrl+O shows full tool output, Ctrl+L clears the screen, Ctrl+D quits, Esc stops a turn. `/resume` with no argument offers the earlier conversations of the folder by what was asked in them.

- Standalone CLI: an input box pinned to the bottom of the terminal, as in Claude Code, with the spinner above it and the mode and keys below. You can type at any time, including while Codico works: Enter sends the message, which Codico reads at its next step (if the turn ends first, it runs next); `!command` runs at once and Codico sees its output; `/commands` run when the turn ends; Esc (or Ctrl+C on an empty box) stops the turn. It uses a terminal scroll region, so output scrolls above the box without redrawing it. `CODICO_DEBUG_KEYS=1` logs key events (never typed text) to `~/.codico/keys.log` for terminals where input misbehaves.

### Fixed

- Standalone CLI: a key typed soon after Esc was read as Alt+key (Node waits 500ms for an escape sequence); Esc now settles after 50ms, which also makes Esc-to-stop prompt.
- Standalone CLI: results of tools run together appeared under the wrong tool line; a result that arrives out of order now names its tool. A file search that found nothing said "1 match".
- Standalone CLI: the TypeScript check (`get_diagnostics`) was offered in projects without TypeScript and showed a red "Project-local TypeScript compiler not found"; it is only offered where the project has its own compiler.

- The README and the CLI guide gave the npm package as `codico`, a name npm refuses because it is too close to `codecov`. The package is `codico_cli`; the command it installs is still `codico`.

## 0.11.0 - 2026-12-20

### Changed

- Each request to the model now begins with the exact text of the request before it, so hosted APIs serve most of it from their prompt cache, and local servers (Ollama, llama.cpp) reuse the work already done on it instead of processing the whole conversation again at every step. Before, older tool results were rewritten as they aged (or once a file read earlier was edited), which changed the start of the request at nearly every step. They are now trimmed together, only when trimming saves enough to be worth one cache miss. In a simulated 40-step session, the share of each request that repeats the previous one rose from 75% to 92% with a hosted model, and from 8% to 80% with a 32k-token local window. A file read again unchanged is sent as a short pointer to the earlier copy. Applies to the editor agent and the standalone CLI.
- Claude (direct API): Claude 4 and later get 32,000 output tokens instead of 8,192 (`CODICO_MAX_OUTPUT_TOKENS` overrides it). Claude 5 models always think, and their thinking counts against this allowance, so a large file could be cut off mid-reply. The effort setting is now sent to the models that take it (Opus 4.5 and later, Sonnet 4.6 and later, Claude 5), and Claude 5 models return a summary of their thinking, shown while they work instead of a silent wait; how much they think, and its cost, are unchanged. A model that refuses these options, or a rate limit that refuses the larger allowance, gets the request again without them.
- Standalone CLI: `search_files` and `find_files` use ripgrep when it is installed. In a 50,000-file project a search took 157 ms instead of 1.6 s with the built-in search, and files listed in `.gitignore` are left out, as in the editor. Without ripgrep, the built-in search looks at up to 100,000 files and folders (it stopped at 10,000 without saying so, and could answer "No matches" for code that exists) and says when it stopped early. Secrets, `.codicoignore` and `.copilotignore` stay excluded; an `rg` inside the project (such as `node_modules/.bin`) is never run.
- Standalone CLI: a `search_files` glob without a folder (`*.ts`) now matches in every folder, not only at the top of the project, and `*.{ts,tsx}` picks either extension.

### Added

- The standalone CLI and Node.js SDK are on npm as `codico_cli`: `npm install -g codico_cli` (Node.js 20 or later) installs the `codico` command. The package carries the release's version, which `codico --version` reports.
- Standalone CLI: `--effort low|medium|high` and `codico config set effort` choose how hard reasoning models think (it was always medium).
- Standalone CLI: the spinner shows the last words of the model's thinking while it works (Claude 5, DeepSeek, local thinking models).
- `codico doctor` reports whether ripgrep was found. `npm run eval:runtime` reports `cachePrefixPct`, the share of each request that repeats the one before (v0.10.0: 66.8%, now 95.8%).

### Fixed

- Standalone CLI: a reply cut off at the model's output limit ended the turn with "Model response ended prematurely". The CLI now asks the model to continue in smaller steps; the cut reply's tool calls are not run, since one may be unfinished. A tool call cut off this way, or by a refusal or a provider error, is no longer reported as "malformed native tool arguments", which hid the real reason (Claude, OpenRouter and OpenAI-compatible providers, in the editor too).
- When Claude declines a request, the CLI and the chat panel say so in plain words instead of an empty answer or "Stream ended: refusal"; the CLI also gives the category Claude names ("The model declined this request (cyber)").
- Standalone CLI: a reply the provider ended with an error (OpenRouter's `error` finish) was taken as the final answer. The turn now stops and says so.
- When a reply fills the model's context window (Claude's `model_context_window_exceeded`), the CLI compacts the conversation and asks again once, as it does for a request refused for its size. The chat panel says why the reply stopped.
- Standalone CLI: the spinner line could wrap in a narrow terminal and leave a broken line behind on each frame.

## 0.10.0 - 2026-12-18

### Added

- The CLI ranks code searches with the editor’s shared index, suggests related tests, batches independent reads and shows the agent’s checklist.
- The CLI and SDK report verification after code edits. A failed check causes a one-shot run to exit with code 1.
- `npm run eval:runtime` measures search relevance, timing, result size and concurrent reads offline.
- Standalone CLI: a modern terminal interface. Answers stream live with Markdown rendering (headings, lists, quotes, highlighted code blocks); tool calls the model writes as text are hidden while streaming. Each tool call is one line with a short result, a spinner shows elapsed time and tokens, and each turn ends with its time, tool count and token use.
- Standalone CLI: approvals show a colored diff and take a single keypress (Enter or `y` approves, Esc or `n` denies, `a` approves for the rest of the session); keys typed during a turn are kept as type-ahead and cannot answer an approval.
- Standalone CLI: `@file` attachments (with line ranges), Tab completion for commands, skills, agents and paths, persistent prompt history, `!command` shell passthrough, multi-line prompts with a trailing `\`.
- Standalone CLI: `/status`, `/mode`, `/cost`, `/diff`, `/compact`, `/init`, `/verbose`; `/model` keeps the conversation; `/resume` accepts an ID prefix.
- Standalone CLI: `codico doctor`, `codico config`, `codico --version`, `-c`/`--continue`, `--verbose`, `--no-color`; user defaults in `~/.codico/config.json`.
- Standalone CLI, easier to use: the first chat in a folder checks that the model works and, if it does not, offers the models this computer can use (pulled Ollama models, Claude Code / Codex logins, providers with an API key) and saves the choice; it then asks once what Codico may do in the folder (read only / edit files / edit and run commands, every action still approved) and remembers it. Shift+Tab changes it; `/model` and `/mode` open arrow-key pickers; `/` opens a command menu; `/help` is a short chat guide; `exit` and `quit` quit.
- Standalone CLI: four chat modes, chosen in the menu before each session, with Shift+Tab or `/mode`: **Ask** (answers questions, changes nothing), **Plan** (read-only, enforced; writes a step-by-step plan, then "Carry out this plan?" runs it with Agent or Auto, or the next message revises it), **Agent** (edits files and runs commands, asking before each one) and **Auto**. `/plan <task>` plans read-only from any mode. `--ask` and `--plan` start in those modes; folders saved as read-only or edit-and-run before become Ask and Agent.
- Standalone CLI: Auto mode (`--auto`, `/mode auto`, Shift+Tab, or the menu before each session) edits files and runs commands without asking; a warning is shown when it is turned on. The mode menu now opens before every chat session with the folder's last choice pre-selected; `--auto` and `--allow-*` skip it.
- Standalone CLI: failures are explained in plain words with a next step ("The model "x" isn't installed in Ollama. Choose another with /model, or install it: ollama pull x"); when the model is the problem, Codico offers a working model and retries the request.
- SDK: `delta` events stream reply text; `TranscriptRenderer`, `MarkdownStream` and the config/doctor helpers are exported.

### Fixed

- Large tool batches now share a context budget. Saved CLI sessions retain complete tool exchanges when older messages are dropped.
- Verification accounts for failed teardown, hidden exit codes and empty test summaries. A later build cannot erase an outstanding failed test.
- Standalone CLI: each launch started a new conversation, so typing "resume" reached a model with no history; starting `codico` in a folder with a conversation from the last three days now offers to continue it (Enter) or start a new one (Esc).
- Standalone CLI: looking for a file that does not exist showed a red "Tool error: ENOENT…" and counted as a failed step; it now reads "Not found: <path>" (ignored and protected files: "Skipped"), in gray, and is not counted as a failure.
- Standalone CLI: long conversations overflowed small context windows (a local 32k model ended with "the reply was cut off", then "too long for this model"), and `/compact` failed with the same error because it sent the whole conversation to be summarised. The agent now learns the model's window from the local server, trims old tool output to fit it, compacts automatically before a request passes 60% of it (keeping the current request and latest steps verbatim), and compacts and retries once when a server still refuses a request for its size. `/compact` uses the same engine, so its summary request always fits.
- Windows: command output in the console's code page (cmd.exe messages, `dir`) was decoded as UTF-8, so French and other accented text showed as "ex�cutable"; output that is not UTF-8 is now read in the OEM code page (850, 437, …). Shared with the VS Code extension's terminal runner.
- Standalone CLI: the model was not told its commands run in cmd.exe on Windows and used `pwd`, `ls` and `2>/dev/null`; the system prompt now states the OS, shell and command syntax to use.
- Standalone CLI: the default budget of 20 model requests per turn stopped app-sized tasks halfway; it is now 50, and when it runs out in a chat, Enter keeps going (Esc stops) instead of an error.
- Standalone CLI: Ctrl+C during a turn did not interrupt it (readline consumed the key); it now stops the turn.
- Standalone agent: a reply interrupted by an abort was returned as a finished (empty) answer when the provider ended the stream quietly; the run now rejects with "Agent stopped". The interrupted request is closed in the history, so the next prompt is not read as its continuation.

## 0.9.2 - 2026-11-22

### Fixed
- Local models: tool calls written in Qwen's XML syntax (`<tool_call><function=search_files><parameter=pattern>…`, or JSON inside `<tool_call>`) were shown as text and never ran; Codico asked once for another format, then reminded the model to verify until the turn ended "Not accepted". They now run like any other call, in the main agent and in subagents, with their parameters typed by the tool's definition, and the raw XML is not shown.
- A tool block that cannot be read (a `write_file` without its `filepath:` line) was dropped without a word, so the model believed it had run; it is now said back with what is missing.
- Numbers in text sent to the model (the compaction marker, clipped terminal and MCP output) followed the machine's locale: on a French system the marker read "9 046" with a narrow no-break space. They are written the same everywhere; two compaction tests failed on such machines.
- Files a command writes its own output to (`npm test > test.log`, `| tee out.txt`) were listed in the change report as changes made by the turn.

## 0.9.1 - 2026-11-21

### Fixed
- Local models: an edit whose old text matched only after relaxing whitespace (tabs written for a file indented with spaces) kept the file's indentation and added the model's (`    	return a + b`), or wrote tabs into a file indented with spaces. The new text now takes the file's indentation, and its outer whitespace is not inserted twice.
- A test file run by its interpreter (`python test_calc.py`, `node tests/api.js`, `npx tsx src/a.spec.ts`) is a test run: it records evidence. Before, it recorded none, the agent cited evidence that did not exist, looped on acceptance until stopped, and the turn ended "Not accepted" though the test passed.
- An acceptance claim citing evidence that does not exist is told which evidence does, so the model can correct it instead of guessing again.

## 0.9.0 - 2026-11-21

### Fixed
- A reply holding a tool call in a syntax Codico does not run (Qwen's `<tool_call><function=read_file>…`) ended the turn as if it were the answer; the main agent loop now says nothing ran and asks for the call again, as subagents already did.
- A reply that ends saying the answer comes next ("I have what I need for the review.") and stops there is asked once for the answer, instead of being taken as it.
- Local models: auto-compact started at 60,000 prompt tokens whatever the model's context window, so a server with a 32k window refused every request once the conversation passed it, and the task ended. Codico now reads the window from the server (or `codico.ollamaContextLength`), compacts at 60% of it at the latest, keeps and summarises less for a small window, and compacts and retries a request refused for its size.
- Local models: thinking sent in `reasoning_content` (llama.cpp, vLLM, LM Studio) or `reasoning` (Ollama) was dropped, so a thinking model showed nothing for minutes. It is shown as thinking.
- Local models: short jobs asked a thinking model for 100 to 300 tokens, which it spent thinking: commit messages and follow-up suggestions came back empty. Thinking is turned off for them, with one retry with more room; a server error or no answer in time is now reported instead of read as an empty answer.
- Local models: the thinking effort setting was never sent; it is sent as `reasoning_effort` when it is not the default.
- Local models: a warning, once, for a setup that does not do what the settings say (a model the server does not have or replaces, `codico.ollamaContextLength` on a server that is not Ollama, an Ollama window under 16,384 tokens); `codico.ollamaContextLength` is ignored for servers that are not Ollama instead of sending every request to an endpoint they lack.

### Added
- `codico.ollamaNativeTools`: native tool calling for local models.

## 0.8.0 - 2026-11-15

### Fixed
- Plan mode (and Ask mode) allows only tools known to look, instead of refusing a list of nine: `remember` (which writes a memory note) and `app` (which starts a command) used to get through. A tool added later is refused until it is classified.
- A plan is made from the code, not from guesses: the plan prompt asks the model to read and search the files first. Before, it said "do not execute anything" and a literal-minded model made no tool call at all.
- "Allow all" on an approval card only counts while that request is still open. A card left on screen after the request was declined (Stop, a headless run) could switch approvals off for the rest of the task with one click. Declined cards are now closed in the panel.
- A model that repeats an acceptance claim in new words is detected as repeating itself: a claim is identified by its criterion, result and evidence, not by its explanation. A turn also ends after the loop guard has fired three times in it.
- `search_code` with `path: "."` (the whole project) found nothing and said so as a success; `"./"`, a folder name without a slash and backslash paths are read as they were meant.
- The reply a headless run prints no longer contains the model's tool fences ("```acceptance```acceptance…") and keeps Codico's own notes.
- The message for a turn with no acceptance criteria no longer talks about web forms and services whatever the task was.
- Ollama models could be loaded with a context far smaller than the conversation, which Ollama truncates silently. New setting `codico.ollamaContextLength` (and `codico run --ollama-context`), documented with `OLLAMA_CONTEXT_LENGTH`.
- Test: a timer-driven task announcement took the answer queued for the next prompt, so the background task merge test failed on most runs on one fast machine (6 of 8) and never after the fix (0 of 12).
- Files changed by a terminal command (a script, `sed -i`, a heredoc) are recorded and checked like an edit. Claude Sonnet often edits this way, and Codico saw none of those changes: no reminder to verify, no request check, no review, so unfinished work was reported as done. The system prompt also asks for edit_file and write_file.
- Tool arguments that are lists of free text (acceptance criteria, evidence ids, the criteria a test run shows) are given as text, one item per line or space-separated. Claude Sonnet wrote invalid JSON for such lists, and Codico could not run the call. Small slips in a complete call (a stray or doubled comma) are repaired, and an unreadable call's error shows what was received.
- Claude's reasoning is sent back with each reply through OpenRouter, so it is kept between tool calls; requests ask for at most 32,000 output tokens, which kept a low balance from refusing them early.
- The acceptance reviewer sees the part of a test file the turn changed (and the changed production code), not its first 8,000 characters; it is also given the request when no criteria were stated, and a missing or failed review never counts as approval.
- The task contract no longer rewrites the request into a checklist of its first sentences and a list of "constraints" guessed from words like "only": the request is shown as written. The phase prompts ask for the change the request needs, in every place it applies, instead of "the smallest change".
- A turn that changed code without stating acceptance criteria ends with Codico's not-verified note.
- Codico's own evidence check no longer uses up the reviewer's disputes, so the reviewer's objections reach the agent while it can still act on them.
- Codico could send the reply back every other step after a test was edited. Words in the test such as "done", "finished" or "error" made the edit look like lifecycle logic, and only a re-read of the test file itself (not the code it tests) closed the check. A passing test run now verifies the change. In the coding holdout this happened 61 times in 24 runs, 22 times in one.
- A check followed by another command on the same line (`npm test > log; echo "exit $?"`) counted as passing whatever the tests did: the line exits with the last command's code. It now has no known result unless its test summary is printed, like a check behind a pipe.

### Added
- `codico run --plan` (or a task starting with `/plan`) produces a plan from a terminal, a script or CI, and `--ollama-context <tokens>` sets the Ollama context window for the run.

### Changed
- Acceptance during the work, not after it: at a turn's first code change without criteria, Codico asks for them then, and a test run can name the criteria it shows (`run_terminal` with `verifies: AC1 AC2`) to record them on its result. The reviewer and the request check ask for the request's own examples to be tested through the code the user calls, at every entry point the request names. With Claude Sonnet 5.5, Codico solved 39 of 39 holdout runs (8 unused tasks and 5 hard v7 tasks, 3 each) with no false completion, for 22% fewer steps than before these two changes.
- The independent review is not called while criteria are missing or unverified, and its context is bounded (48,000 characters of source and 36,000 of tests, shared between files).
- The coding holdout can set the reasoning effort (`effort`), and each run's result keeps the conversation the model had.
- The coding holdout records each reminder that sends a reply back, by its kind, and each failed model request (out of credits, rate limited, provider down); the runner prints the error next to the result. The Coding Holdout workflow takes a task suite file and can run the noop agent. `eval/tasks-unused.json` holds the 10 valid mined tasks v7 does not use.

## 0.7.0 - 2026-10-16

### Added
- Coding-holdout quality scorecard. Besides passing the hidden verifier, each benchmark run is scored on whether it broke none of the project's tests (the suite runs before and after the agent), tested its change after the last edit, recovered from failing checks, changed no source file outside the historical fix, and claimed completion only when it was verified. The scorecard also gives pass@1 against pass@k and the cost per verified success, each with the proposed target. Reference agents run on the same tasks: Claude Code (`--agent claude-code`, scored from its own commands and results) and an oracle that applies the historical fix (`--agent oracle`, which shows broken tasks rather than weak agents). `scripts/eval/compare.js` compares two runs task by task, with a sign test. The manual Coding Holdout workflow can run any of them.
- Coding holdout v7: 30 tasks, each proven valid (its hidden test fails with no change and passes with the historical fix; checked with `--agent noop` and `--agent oracle`). An oracle audit showed that v6 could score only 9 of its 26 tasks: 16 verifiers load a module the fix itself created, and one verifier file did not exist at its commit. v7 keeps those 9 and adds 21 tasks mined from fix commits by `scripts/eval/mine.js`. v6 is archived.

### Changed
- **Offers don't end unfinished work:** a reply that ends by offering to continue ("Say the word and I'll start") or by asking how to proceed, after the turn changed code that Codico's check does not accept yet, is sent back once to do the remaining work. It may still ask when the request truly leaves the choice open. On Claude Haiku 5.5, two holdout tasks ended this way: one asked which fix to make although the request named it, and one offered to wire in what it had written.
- **Escalation to a stronger model** (`codico.escalationModel`, an OpenRouter model; off by default). The rest of a task is handed to that model when the independent reviewer disputes that the request is met, or when the task makes no progress for 20 steps. In the coding holdout, Claude Sonnet 5.5 solved all four tasks it was given where DeepSeek V4 Flash had failed, in 8–26 steps rather than 47–145.
- **Verification needs a check of the project with a known result.** A script of the agent's own, or a check whose exit code a pipe hides and which printed no test summary (`npx tsc … | head`), no longer satisfies Codico's verification of a change.
- A reviewer's dispute goes back to the agent up to twice, not once. The review is repeated only when the code or evidence changed.
- A turn that did work but ends without any text is asked once for its final answer: what changed, how it was checked, and what is not done.
- **Reviewer sees the request:** the independent acceptance reviewer is now given the user's request. It judges whether the criteria and the tests, together, cover the request as asked: every case, argument and value it names, and no different mechanism or narrower case. A "no" disputes the acceptance and goes back to the agent before the reply may end. In the coding holdout, the remaining false completions all passed criteria and tests the agent had written for its own version of the request.
- **Reply never contradicts the report:** when acceptance criteria were stated and Codico's check does not accept the work, the reply ends with a note giving the verdict and what is not verified, whatever the reply above it claims.
- **No-progress stop:** after the code has first changed, a turn stops after 20 steps in a row with no code change and no new check result. Re-running checks with the same result, re-reading and re-recording criteria do not count as progress. One holdout run spent 53 steps after its last code change.
- **Proving the request is met:** before a reply that changed code may end, the agent is asked once to show that the request itself is met. It is asked when it stated no acceptance criteria, or when no check of its own failed before the change and passed after it.
  - Stated criteria must use the request's own words.
  - The test must cover exactly the scenario the user described.
  - Replacing the requested behavior with something else (a new syntax, option or mode callers must switch to) does not count as meeting the request.

  A new system-prompt rule says the same: reproduce first, then fix what was asked. In the coding holdout, most false completions passed checks the agent had written for its own variant of the problem. One example: it added a four-backtick tool form instead of fixing the parser for the normal form.

### Fixed
- Debugger: a rerun could stay paused at the program's first line until the 60-second wait ran out. A Node program runs in a child debug session, and its first event (the pause on entry, which Codico continues once its exception settings are in force) could arrive before VS Code reported the session started. It was then not recognised as Codico's, so it was never continued. Sessions are now recognised by their parents on their first message.
- A check whose result cannot be told, such as an exit code hidden by a pipe with no test summary, was recorded as failed evidence. Criteria citing it were reported as failing even when the tests passed. It now counts as no evidence either way.
- The independent acceptance reviewer ran only after the agent's final reply, so a criterion it disputed was shown to the user but never reached the agent, which had already presented the work as done. The review now runs before the reply may end. A disputed criterion goes back to the agent once, with the reviewer's reason. At the end of the turn the criteria are reviewed again only if the code or the evidence changed.
- The reviewer saw only descriptions of the evidence ("7 passed"), not what the tests assert. It now also reads the test files the agent wrote or changed, and is told that a loose assertion (a substring, a trimmed value) or one testing a different case does not show a criterion.
- Unit tests: a hung test now fails after 2 minutes (`--test-timeout`), naming itself, and every CI job has a time limit. A Windows run had hung in one test for 27 minutes until it was cancelled.
- A check chained after an output filter, such as `npm run compile | tail -5 && node --test …`, was taken for a build whose result was hidden by the pipe. The test run was missed, every such run counted as not passed, and the acceptance criteria that cited them were reported as failing. The filter now ends at the next command, and the test result is read from its summary.
- A failed run of a check no longer fails a criterion once a later run of the same check has passed. This covers reproducing a bug by restoring the old code in the terminal, for example with `git stash`.
- Criteria that fail on the final code are now included in the reminder before a reply may end. Before, only unchecked criteria were, so a reply could present the work as complete while its own report said it failed.
- With a step limit set (`codico.maxIterations`), a task could end right after the agent ran its tests or build, before it read the result. It then never learned whether its change worked, and its last message announced a check it never saw. The step after a check now always runs, up to 5 steps past the limit.

## 0.6.0 - 2026-10-15

### Added
- The agent drives the debugger (`debug` tool): starts a test or program under VS Code's debugger (a launch configuration, a file, or a command in the JavaScript debug terminal), stops where a failure is thrown, sets breakpoints (conditions, logpoints), continues, steps and pauses (each step answered with where it stopped, the source, the call stack, the variables' runtime values and the recent output), evaluates expressions (read-only ones without asking), and reruns the session after a fix. Starting a program, and evaluating anything but a plain read, are asked for like commands; only Codico's own sessions are stopped.
- Agent teams across repositories. With several git repositories (the workspace's folders, and `codico.repositories`), the orchestrator is told their dependency order (from `package.json`, `go.mod`, `pyproject.toml`), starts workers in each (`repo`), runs integrated tests with every repository side by side and the workers' branches merged (`integrate`), and opens linked draft pull requests in dependency order, each naming the others and what to merge first (`publish`, asked every time). A worker is merged into its own repository.
- **Codico: Marketplace**: community skills, agents, MCP servers and hooks from a registry, searchable, installed into the project. Each version is pinned to a commit of its publisher's repository and a content hash, checked on download; before installing you see what it adds, its declared permissions and a security scan of every file. Updates (checked daily) and uninstalls touch exactly what was installed, recorded in `.codico/packages.json`, and keep files you changed. `codico package check` and `codico registry verify` for publishers and the registry's CI. Setting: `codico.marketplaceRegistry`.

### Fixed
- A reply that ended with an offer ("If you meant a file containing `{}`, let me know and I'll adjust it") was taken for an announced step the agent had not taken, and the agent was sent back up to twice to "issue that tool call", for nothing: two extra requests on a finished task. Offers and replies that say the work is done now end the turn.

## 0.5.1 - 2026-10-15

### Fixed
- A background task or a team's worker that ended with a question was reported as finished, and its question showed only as raw text in its collapsed log. The question's tag usually arrives split across the pieces a model streams, and only single pieces were looked at; the whole reply is now. Such a task now says it needs you, and the Agents view shows its question in its card with the options as buttons (several choices: select, then Send; "Other…" to write an answer). `codico run` exits with 2 for such a reply, as documented.

## 0.5.0 - 2026-10-15

### Added
- Automations (**Codico: Automations**, off until turned on for a repository). An issue labelled `codico` or a new CI failure on the default branch starts a job: an agent in its own worktree, started from GitHub's branch, run in this window. Its work becomes a draft pull request (after asking, unless publishing is set to go on by itself). Codico then follows the pull request: a CI failure, requested changes or a new review thread resumes the same agent with its conversation (kept on disk, so it survives a reload) and the failing log or the comments, and the fix is pushed to the same pull request, until it is merged or closed. Outside text is quoted as such; a job's commands run unattended only in the command sandbox. Settings: `codico.automationPollSeconds`, `codico.automationPermissions`.
- Automations answer review comments: after working on them, the agent's reply to each is posted in its thread once the fix is pushed (asked first unless publishing goes on by itself). Only feedback from the repository's owner, members and collaborators resumes a job.
- `codico automate`: the automations without the editor (GitHub Actions, cron, a server), with their state kept in `--state-dir` between runs; a job's worktree is made again from its pushed branch on a fresh checkout. **Codico: Add GitHub Actions Workflow for Automations** writes a workflow that runs it on GitHub's events.
- End-to-end verification. For a feature or a fix the agent states acceptance criteria, reproduces a bug before fixing it, starts the app (`app` tool: a dev server in the background, stopped when the task ends), uses it in the browser, and checks it with `browser_expect`, an assertion Codico runs itself and records as evidence along with test and build results. Console errors, page errors and failed requests are reported and kept. A criterion is verified only on evidence observed after the last code change; the agent is reminded of criteria it has not verified. An independent review (one request without tools or the agent's reasoning) agrees or disputes each criterion. Screenshots, an animated replay and a report are saved in `.codico/evidence/`. Settings: `codico.acceptanceChecks`, `codico.acceptanceReview`.
- Agent teams, in one window. `/team <goal>` makes the agent in the panel the orchestrator of a team: it plans, starts named developers and testers (`backend`, `frontend`…) that work in parallel, each an agent with its own conversation in a git worktree and branch of its own, waits for their reports, has a read-only reviewer check their patches, sends them corrections or answers, and merges their branches into the workspace after your approval. A merge that conflicts is undone. After merging, it runs the build and tests as an acceptance gate. A tester starts from a developer's branch.
- The Agents view in the panel: each worker's or background task's status, steps, tokens, current step, change-report verdict, processes left running and log, with Reply, Stop and Open (its worktree in a separate window). Their approval cards appear in their place there, named after them, and "Allow all" given to the orchestrator never covers them.
- New settings: `codico.teamMaxWorkers` (default 3), `codico.teamWorkerPermissions` (default: edit freely, ask before commands) and `codico.backgroundTasksRunIn`.

### Changed
- The change report separates acceptance from checks: its headline is *Accepted*, *Partly accepted*, *Disputed* or *Not accepted* when criteria were stated, and *Checks pass* (formerly "Verified") otherwise, with a note that passing checks do not show that the request is met.
- Background tasks (`/background`) run in this window by default, next to your conversation, in their own git worktree as before, and are followed and answered in the Agents view. A task can be answered or given more to do after it has finished. Set `codico.backgroundTasksRunIn` to `windows` for the previous behaviour (a VS Code window per task).

- Internal: the main agent file (`agentProvider.ts`) is split by responsibility, from 2,895 lines to 1,429. The agent loop now lives in `agentTurn.ts` and reaches the panel only through a narrow interface; the workspace tools, approvals, thread list, compaction, panel commands and turn setup each have a module of their own. Each file has its own size budget in the architecture test, in place of one limit for the main file. No behaviour changes.

## 0.4.1 - 2026-10-13

### Security
- Checkpoints (0.4.0) copied every file that `.gitignore` did not exclude into Codico's store, so a `.env` or key file in a project that does not ignore it was kept there, in a folder other local users could read, for as long as the store existed. Credential files are now never copied, whatever `.gitignore` says; the store is readable by your user only; checkpoints are deleted after 14 days (`codico.checkpointRetentionDays`); and a store created by 0.4.0 is deleted the first time this version uses it, so nothing it may hold is left behind. Reported in an external review.

### Fixed
- Background tasks were only shown in VS Code's status bar at the bottom of the window, where they were easy to miss. The Codico panel now shows them too, next to its own status, and a click opens the list.
- A background task whose window was waiting for VS Code's "do you trust this folder" question stayed at "starting" with no explanation. It is now shown as waiting for you, and a notification says where to answer.

## 0.4.0 - 2026-10-13

### Added
- Running without the editor: a `codico` command (`bin/codico.js` in the extension; **Codico: Copy Command-Line Command** copies its path) runs one task from a terminal, a script, CI or a schedule. It starts VS Code for the task, prints the agent's reply and steps, and exits with 0 (finished), 1 (failed), 2 (the agent asked a question) or 3 (something was not allowed). Nothing is allowed unless an option says so: `--allow-edits`, `--allow-commands`, `--allow-web`, `--allow-hooks`. Keys are read from environment variables, and `--json` gives machine-readable output.
- Pull-request workflow: **Codico: Create Pull Request** pushes the current branch and opens a pull request for it, and a background task's branch can be published the same way from **Codico: Background Tasks**; a confirmation shows what is published and where, and offers a draft. **Codico: Address Review Comments** gives the agent the unresolved review threads of the branch's pull request as a task, with the comments treated as outside text. Codico does not post comments or resolve threads.
- Command sandbox: with `codico.commandSandbox` set to `auto` or `required`, the agent's terminal commands run confined by the operating system (bubblewrap on Linux, the built-in sandbox on macOS). A command can read the machine but write only in the workspace, package caches and temporary folders; it cannot read credential folders such as `~/.ssh`; and the network can be switched off. When a command fails because of that, the agent is told so. Off by default; the settings are per machine, so a project cannot change them.
- Project memory: the agent can save short notes about a project (a convention, the command that runs the tests, where something lives, a mistake to avoid) with a `remember` tool, and every later session starts with them. They are kept in `.codico/memory.md`, a Markdown file you can edit, commit or ignore; each note is written through the normal file-change approval and can be undone. Notes are given to the model as reminders to check against the code, text that looks like a secret is refused, and after web content was read in a turn a note is never saved unseen. **Codico: Open Project Memory** opens the file; `codico.memory` turns it off.
- Durable checkpoints: with every message Codico records the whole workspace in a git repository of its own, outside the project. Rewinding to a message now restores every file to what it was then, including what terminal commands created, changed or deleted, and it still works after VS Code is restarted. Until now rewind only knew Codico's own edits and lost them when the window closed. **Codico: Undo Last Rewind** brings back the state before a rewind; **Codico: Clear Checkpoints** frees the space; `codico.checkpoints` turns them off. Files your `.gitignore` excludes are neither copied nor restored, and your project's own repository is never touched.
- Web search: a `web_search` tool lets the agent look something up without being given an address, and returns up to 8 results that it can then read with `fetch_url`. DuckDuckGo is used by default and needs no key; Brave Search can be chosen with a key (**Codico: Set Web Search Key**), and `codico.webSearch: off` removes the ability. Each search is asked about first and names the engine the query goes to; results are treated as untrusted content.
- Background tasks: `/background <task>` (or **Codico: Start Background Task**) runs a task in a git worktree and branch of its own, in a second window, while you keep working. A status bar item and notifications in your window say when a task finishes, fails or needs you; **Codico: Background Tasks** lists them, shows everything a task changed as one patch, merges it into your branch (a conflicting merge is undone) or discards it. Several tasks can run at once, one window each.
- A usage record with every reply: the task's requests one by one (prompt, completion and cached tokens, and whether a subagent made the request) and the points at which the conversation was compacted. Until now only task totals were kept, so a question like "why did this task use 3 million tokens" could not be answered from the thread. The token tooltip also shows how many requests the task has made.

### Changed
- File reads that are still current are no longer trimmed from the conversation. Codico replaced any tool result over 6,000 characters with a "compacted, re-run the tool if needed" note once six newer large results existed. For a file read that mostly produced another read of the same lines, a full request to save part of one. A read is now kept while its file has not been edited since and no later read holds the same lines, up to 120,000 characters of such reads in total; a read made stale by an edit, or repeated by a later read, is trimmed as before.

## 0.3.17 - 2026-10-13

### Security
- The contents of every open editor tab (up to five, 5,000 characters each) were added to each message, including tabs of files excluded by `.codicoignore` and files outside the workspace: a `.env` left open in a tab was sent to the model. Tabs are now sent as names only, and a tab the agent could not read itself is not named.

### Added
- Duplicate a thread from the thread list (⧉, after rename). The copy has the same conversation, what the panel shows and what the model sees, under the name "<original> (copy)"; it opens straight away and is never pinned. The original is left untouched, the two are independent, and duplicating is refused while a reply is running. Written by Codico's own agent as a test task, then reviewed and ported.
- After **Stop**, if commands of the task left background processes running (a dev server, a watcher), the reply ends with a note naming them and a **Stop them** button. Stop itself still leaves them running, as before; they were only visible as a chip in the status bar.

### Changed
- Smaller additions to the conversation, from the review of a recorded task:
  - Open tabs are named, not included (see Security). In that task the block held `package-lock.json` and `.gitignore`, 6,500 characters resent with each of about 60 requests. Lock files and generated output are not listed.
  - `search_files` returns at most 40 matches, 6 per file and 200 characters per line, followed by the exact number left out and the files they are in, so the next search can be narrower. It used to return up to 100 matches of up to 500 characters.
  - A reminder attached to tool results while a condition holds ("a helper import is still unwired…", sent 14 times in that task) is given in full the first time and as one short line afterwards.
- Reads no longer repeat what the model already has. In a recorded task a third of all lines read (1,312 of 3,823) were already in the conversation and unchanged, most of them slices of one long file read 15 times. `read_file` now checks the conversation for earlier text of the file: lines that are still there and still equal to the file are left out (a pointer for a fully known range, only the new lines for an overlapping one). Changed lines are always sent, and nothing is assumed after a compaction, a rewind or a thread switch, because the check reads the conversation as it is instead of remembering what was sent.
- After an edit, the agent was told to "re-read the edited control flow". The edit result already shows the changed lines, so it is now told to check those, and to read only what the result does not show.
- One search instead of two. The thread bar had a button to find in the open conversation and another to search all threads, each with its own box. There is now one button and one bar (`Ctrl+F`), with a **This thread / All threads** switch that keeps what you typed. In all threads the results are listed under the bar; picking one opens that thread and switches back to its highlighted matches.

### Fixed
- After an edit, Codico told the agent that the file "still contains an unreferenced local import" for imports that were unused before the task began. In a recorded task this sent the agent on an unrequested cleanup of the main file's imports, about eight requests. Only imports the edit itself left unused are reported now.
- The change report counted almost every line of a long file as changed when a task edited it in two places far apart (a 2,865-line file with 26 lines added and 1 removed was reported as +2819 −2794). Line counts are now exact unless the file was rewritten almost entirely. The same correction makes such an edit two separate changes in Edits mode's per-change review, and a short diff on the approval card, where it used to be one block of the whole region.
- Stopping a task after one of its tools had finished lost that tool's result for providers that use the text tool format (Claude Code and ChatGPT logins, Ollama): the conversation kept the call but not what it returned, so on the next message the agent did not know an edit had been applied or what a command printed. The results are now kept, as they already were with native tool calls.
- Stop waited for web fetches, browser actions, workspace searches and diagnostics to finish or time out (up to 15 seconds for a fetch, 30 for a page load) with nothing shown meanwhile. It now ends the reply at once.
- A message queued for the agent's next step is discarded with the turn it was queued in (when it is stopped or ends), not only when the next message is sent.

## 0.3.16 - 2026-10-12

### Added
- Remembered commands: a terminal command's approval card offers **Always allow in this workspace**, for the command as written or, for known build and test tools, with any arguments (`npm test *`, `git status *`, `pytest *`). Such a rule never covers a command that chains, pipes, redirects or substitutes, so `npm test; rm -rf ~` still asks. **Codico: Remembered Commands** shows the list and removes entries. Rules are stored per workspace outside the repository, and are set aside for a turn in which the agent read web or MCP content.
- Per-change review in Edits mode: a proposed edit with several separate changes lists each one under the file with its lines, and each can be accepted or rejected by itself. Accepting one writes only that change (and is its own undo step); the rest stays proposed. Until now a file's proposal could only be taken or left whole.
- A message typed while the agent works reaches it at its next step. It used to wait until the whole reply had ended, so correcting a task meant pressing Stop. It is now given to the model together with the result of the step in progress, the reply shows where it was taken in, and the task carries on. If the task finishes first, the message is sent as a normal follow-up, as before. Commands (`/…`) and messages with attachments still wait for the reply to end.
- Rewind: every message of yours has a ↺ button that takes the conversation back to just before it and puts back the files Codico changed since, across any number of turns. A dialog lists the files first and offers the conversation alone; a file you edited by hand since is asked about and kept unless you say otherwise; a file Codico created is deleted again. The removed message returns to the input box, and Redo reapplies the rewound changes one at a time. Not restored: what terminal commands changed, and changes made before VS Code was last restarted.
- Search in the provider list, as in the model list: type to narrow it, Enter takes the first match, Escape closes.

### Fixed
- The panel's top row at narrow widths: the logo was squeezed under the provider selector while unused space sat next to the buttons, and below about 450px the buttons were pushed off the panel. The buttons now stay at the right of the first row, and in a panel of 480px or less the provider, model and effort selectors take a row of their own beneath it. A long model name is cut short instead of pushing anything out.
- The provider list could not be scrolled: in a panel shorter than the list its last entries (the local providers) were cut off and out of reach. Every dropdown now fits the room it has, above or below its button, and scrolls the rest.
- The actions of a thread in the thread list (pin, rename, export, delete) were invisible until the pointer was on the row. They are now always shown, dimmed, and at full strength on hover or keyboard focus.
- The actions on your own messages (rewind, edit, delete) are likewise shown without hovering.

## 0.3.15 - 2026-10-12

### Added
- Local code search for the agent: a `search_code` tool that ranks the whole repository for a description or identifiers and returns the best-matching definitions with file and line, the symbols they define, a few of their lines and the files that import them. It is symbol-aware (files are cut at function and class boundaries; the chunk that defines a symbol outranks those that mention it; `autoCompactThreshold` and "compact threshold" find the same code), built on your machine on first use with no API key, kept current as files change, and sized for large repositories (`codico.codeSearchMaxFiles`, default 5,000 files). Source ranks above tests and documentation unless the question asks for those; a running language server's symbols and, if you built it, the embeddings index are blended in; importers are found for JavaScript and TypeScript (relative and aliased), Python, Java, Kotlin, Rust and Go; and every open workspace folder is searched. It applies the read tool's protections: nothing from `.codicoignore`d files, from files behind a symbolic link out of the workspace, from `.env` and other credential files or private keys. Available in Ask mode and to subagents.
- Lifecycle hooks: a project can run its own commands around the agent's edits and terminal commands from `.codico/hooks.json` (`beforeEdit`, `afterEdit`, `beforeCommand`, `afterCommand`, each with an optional `match`). A `before` hook that fails refuses the call and its output is given to the agent as the reason; an `after` hook's output is added to the result, so a linter or a rule check reaches the agent without being asked for. Hooks run only in a trusted workspace and after you approved the exact command once. **Codico: New Hooks File** writes a starting file.

### Fixed
- While a subagent worked, the status bar showed no token usage: its requests were added to the task total but never sent to the display. Each subagent request now updates the token count (marked "subagent") and the task total as it happens, the status reads "Subagent working…", and the context meter keeps showing the main conversation.

### Changed
- Subagents stay closer to the question. In a recorded run a subagent had its answer after 6 tool calls and made 32 more, because the task it was handed asked for definitions, tests and related code as well. Now: the agent is told to delegate exactly what it needs and no more; a subagent is told to stop as soon as it can answer; after 12 tool calls it is reminded once that it may already have the answer; and the default limit `codico.subagentMaxSteps` is 10 requests (was 15).

## 0.3.14 - 2026-10-11

### Added
- Subagents: the agent has a `delegate` tool that hands a look-around task to a second agent with a conversation of its own. The subagent reads and searches (read-only: no edits, commands, web or further delegation) and returns a short report; what it read never enters the main conversation. It can take one of the project's agents (`.codico/agents`) as its role, shows as a step with its own reads under it, counts toward the task's tokens, and is limited to `codico.subagentMaxSteps` requests (default 15). Works with every provider, in both tool formats.

### Fixed
- Ask mode with models that are used to another tool syntax (seen with Claude through the Claude Code provider): the read-only prompt showed the tool formats without saying they are the only way to call a tool, and the model wrote XML tool calls, which Codico does not run, followed by results it made up. Both prompts now say to use the fenced formats only and never to write tool results.

## 0.3.13 - 2026-10-11

### Changed
- Fewer requests per task. The agent was told to make one tool call per reply, so every look at the code cost a full request (around 36,000 tokens each in long tasks). It is now told to issue independent reads and searches together in one reply; the loop already ran several calls per reply.
- `read_file` shows line numbers (`<number><tab><text>`, like `cat -n`). Without them the agent fetched numbered text through the shell (`cat -n`, `grep -n "" file | sed -n …`), one request per look: in one recorded task 186 of 237 terminal commands were this. The prompt now also says to read and search with the read and search tools, not the terminal.
- An edit whose old text was copied with those line numbers is applied without them.
- The text tool format documents `start_line` / `end_line` for `read_file` (they were accepted but not shown).
- Less of Codico's own text in the conversation, which is resent with every request whatever the provider:
  - The note that announces a phase (after every edit: "satisfy the acceptance contract") repeated the phase's rules and the whole task description each time, about 4,900 characters. A repeat now names the phase, points to the rules and the task already in the conversation, and adds only what is new (the edited file, the next step). After a compaction the next note is complete again. On a recorded conversation this removed 9.7% of its size.
  - An edit's result no longer echoes a long insertion back in full (its first and last three lines are shown; the rest is in the edit itself), cuts lines over 240 characters, and numbers its lines like `read_file`.
  - The lifecycle audit attached to edits is for code: it is no longer added to edits of Markdown, JSON, YAML, CSS, HTML and other prose or data files, where a word like "done" or "error" set it off.

## 0.3.12 - 2026-10-11

### Added
- Drafts and reading position: each thread keeps its own unsent message and where you were reading, through thread switches, hiding the panel and reloading the window.
- Context meter in the status bar: how close the conversation is to auto-compaction, as a bar and a percentage of the threshold; the size of the last request when auto-compact is off.
- Code blocks have **Insert** (at the editor's cursor, replacing the selection) and **New file** (an untitled editor in the block's language) next to Copy.
- Export a thread as Markdown from the thread list (⤓): save to a file or copy. It holds your messages, the replies, the steps taken and each change report.
- A queued message can be edited: **Edit** on its banner puts it back in the box.
- Change report: a reply that changed files ends with a card giving a verdict (Verified, Checks failing, Not verified), the files changed with lines added and removed, the test, build, type-check and lint commands that ran with their results, and what was not covered. A check that failed earlier in the turn and passes now is marked "was failing". Results are not taken on trust: a check that ran before the last file change does not count, and neither does a success hidden behind a pipe unless the test runner's summary shows it. Built from what Codico observed, with no model request; "Copy as Markdown" for pull requests; `codico.changeReport: false` turns it off.
- MCP catalog: **🔌 MCP** in the chat header lists known servers (Playwright, Chrome DevTools, Context7, Memory, Sequential Thinking), each pinned to a version and checked to connect with Codico. A card shows the exact command; **Add…** opens a VS Code dialog with that command, its requirements and tool count, and adds the server to this project (`.mcp.json`) or to all projects (user settings) only when you choose. **Remove** takes it out. The panel can only name a catalog entry: the command always comes from the bundled catalog.
- Project skills and agents: a project can define its own, as Markdown files in a `.codico` folder committed with the code. A skill (`.codico/skills/<name>/SKILL.md`, the same layout as Claude Code's) holds the steps for one kind of task: Codico is told its name, description and path and reads it when a task matches, or you run it with `/name`. An agent (`.codico/agents/<name>.md`) is called with `@name` and puts its instructions in charge of the turn. Both appear in the `/` and `@` menus marked "project", "Codico: New Skill" and "Codico: New Agent" create a starting file, and file changes are picked up at once. Files with an unusable name, no instructions or more than 20,000 characters are skipped with a message; nothing is loaded in an untrusted folder.

### Changed
- Approving a plan switches the mode tab from Plan to Agent: the plan is being executed, and your next message is an ordinary agent message instead of a new plan.

### Removed
- The pause that asked "Continue?" every 50 steps, and its setting `codico.checkpointSteps`. A long task now runs until it is done or you press Stop; `codico.maxIterations` limits a run only if you set it (its default is no limit). The optional token budget (`codico.taskTokenBudget`) still pauses when you set one.

### Fixed
- Copy on a code block did nothing while the reply was still streaming, or in a reply loaded from a thread saved by an older version: the button was only wired up when a reply finished. Clicks are now handled in one place.
- A queued message replaced whatever you had typed while it waited. The typed text now stays in the box.
- The queued-message banner could be wider than a narrow panel.

## 0.3.11 - 2026-10-10

### Fixed
- ACCO (`codico.accoEnabled`) was applied to OpenRouter requests only: with a direct provider model (for example your own DeepSeek key) the setting did nothing. Direct provider requests now pass through ACCO too, for all three request shapes (OpenAI-compatible, Anthropic, Gemini), with the same fail-open behaviour: if ACCO is down, slow or rejects a request, the original request is sent. Ollama, Claude Code and ChatGPT requests are still not optimized.

## 0.3.10 - 2026-10-10

### Added
- Find in a conversation: `Ctrl+F` / `Cmd+F` in the chat (or the ⌕ button) opens a find bar. Matches are highlighted in messages, replies, code and reasoning, with a count and `Enter` / `Shift+Enter` to step through them; a match inside a collapsed code block, a folded run of steps or a closed reasoning trace opens it. It keeps up with a reply that is still streaming.
- A result of the search across threads now opens that thread with its matches highlighted, instead of leaving you to look for them.
- Notifications when you are not looking at the chat: a reply finished, or Codico is waiting for your approval (a file change, a command, a "continue?" pause). A desktop notification when VS Code is in the background, a notification inside VS Code with "Show Codico" when only the chat is hidden. `codico.notifications: "off"` disables it.
- First-run onboarding: a "Get started with Codico" guide opens once after install (and from the "Codico: Get Started" command), and until a provider is set up the empty chat offers the ways to do it — an OpenRouter key, your Claude Code or ChatGPT login (marked "found on this machine" or "not installed"), your own provider key, or local Ollama.

## 0.3.9 - 2026-10-10

### Added
- ChatGPT provider: run Codico through OpenAI's `codex` command and your ChatGPT login (`codex login`), with no API key. Pick "ChatGPT" in the provider menu, then GPT-6.1 Sol, GPT-6 Sol, GPT-6 Astra, GPT-6 Luna or GPT-5.5 (what your plan allows). Codex runs read-only with its shell, web search, plugins and other tools switched off and without your Codex settings — Codico keeps control of files and commands, with its approvals. The reply arrives in one piece (Codex does not stream it), an `OPENAI_API_KEY` in the environment is not passed on, and `codico.codexPath` points to the command when it is not on the PATH.
- OpenAI adapter for the direct provider (your own OpenAI key). The models are now GPT-6.1 Sol, GPT-6 Sol, GPT-6 Astra, GPT-6 Luna, GPT-5.5 and GPT-5.4 Mini; ids saved by older versions keep working. Reasoning effort follows the effort selector, and when a model refuses the option the request is sent once more without it.
- Gemini adapter for the direct provider (your own Google AI Studio key). The models are now Gemini 3.8 Flash, 3.5 Flash, 3.5 Flash Lite, 3.1 Pro, 2.5 Pro and 2.5 Flash. Thinking follows the effort selector (a thinking level on Gemini 3, a token budget on 2.5), thought summaries are shown in the reasoning panel, and cached prompt tokens are reported.
- Claude Code provider: run Codico through your installed `claude` command and Claude login, with no API key. Pick "Claude Code" in the provider menu, then Sonnet, Opus, Haiku or Fable (Claude Code's aliases for its current models). Claude Code's own tools are switched off — Codico keeps control of files and commands, with its approvals. The command is found on the PATH or inside the Claude Code VS Code extension (`codico.claudeCodePath` overrides it). Usage counts against your Claude plan's limits.
- Provider menu in the chat header: choose OpenRouter, Claude Code (your Claude login), one of the direct providers (your own key: Anthropic, OpenAI, Google, Groq, DeepSeek, Mistral, Grok, Cerebras) or local Ollama; the model menu then lists only that provider's models and remembers the last model used with each. Providers without a key are marked "no key", and picking one asks for its key. Ollama models can now be picked from the header (they were missing from the old single list).
- DeepSeek adapter for the direct provider (your own DeepSeek key). The models are now DeepSeek V4.1 Flash (`deepseek-flash`) and DeepSeek V4 Pro (`deepseek-v4-pro`); `deepseek-chat` and `deepseek-reasoner` saved by older versions keep working. Thinking is shown in the reasoning panel and follows the effort selector (Low → low, Medium → high, High → max), and the token counter shows DeepSeek's cache hits.

### Changed
- Status bar in a narrow panel: the background-process button is no longer shortened to "⚙ 1 ✕". When the row is full, it and Stop move together to a second row, both whole and at the right edge.

### Fixed
- Direct OpenAI: requests sent `max_tokens`, which OpenAI's reasoning models (o-series, GPT-5 and later) refuse, so those models failed on every request. The limit is now sent as `max_completion_tokens`, with room for the model's reasoning.
- Direct Gemini: the output limit was 8,192 tokens, which a thinking model (2.5 and later) can use up on thinking alone, cutting the answer short or leaving it empty; follow-up suggestions, commit messages and compaction summaries had the same problem with their much smaller limits. Thinking models now get 65,536 tokens, and one-shot jobs ask for little thinking and leave room for it.
- Direct Gemini 3 with tools: Gemini 3 signs each tool call and answers 400 when the call is sent back without its signature, so the agent failed after its first tool call. The signature is now stored with the call and sent back.
- Direct Gemini: thinking tokens were left out of the output token count.
- Direct DeepSeek with tools: DeepSeek requires each reply's reasoning to be sent back with later requests and answers 400 otherwise, so the agent could fail after its first tool call. The reasoning is now stored with the reply and sent back.
- With only a direct provider key set (for example DeepSeek) and no OpenRouter key, Codico still asked for an OpenRouter key: the default model is an OpenRouter one, and saving a direct key did not select one of its models. Now, when the selected model needs an OpenRouter key that is not set, Codico switches to a provider you have a key for (the same vendor when possible) and says so; saving a direct key switches straight away or offers to. The header's model selector follows the setting.
- Direct OpenAI-compatible providers now report cached prompt tokens (`prompt_tokens_details.cached_tokens`).

## 0.3.8 - 2026-10-10

### Fixed
- The task list's progress bar never filled (it was an inline element, which ignores width).
- "↓ Jump to latest" could sit over the Attach toolbar; it now stays inside the message area.
- The Stop button was pushed out of view when the background-process chip appeared in a narrow panel. The status bar now shortens its text with "…", the chip becomes "⚙ 1 ✕" when space is short (full text on hover), and Stop stays visible.
- Compaction could replace the conversation with a broken "summary": some models (seen with DeepSeek V4 Flash) continued the transcript in its own format instead of summarising it, Codico accepted any non-empty answer, and the agent forgot the work it had done (then re-read files to recover). The transcript is now delimited with the instruction repeated after it; an answer that copies the transcript or is far too short is rejected and retried once, and otherwise the history is kept unchanged. A failed automatic compaction is not retried on every step, and the summary has more room (4,000 tokens, low reasoning effort on OpenRouter).

### Changed
- Reading a large file (over 600 lines) without a line range returns an outline of its functions or sections with their line ranges, and its first 80 lines, so the agent reads only the part it needs instead of paging through the file 300 lines at a time (each page stays in the context and is resent with every request).
- An edit's result shows 10 lines around the change (was 3), so the next nearby edit usually needs no re-read.
- Auto-compaction starts at 60,000 prompt tokens by default (was 100,000), keeping long tasks' requests smaller.
- The task list (plan execution and the agent's own task list) is redesigned: numbered badges that turn into a green check when done or a red cross when failed, the task in progress highlighted with a pulsing ring, a bold title with its details below, code and bold rendered instead of raw backticks, and "3 of 14 done" in the header, which also names the task in progress while the list is collapsed.
- The task token total shows how much was served from the provider's cache ("task 7.6M tok (82% cached)"); cached tokens are counted but billed at a fraction of the price.

## 0.3.7 - 2026-10-09

### Added
- Grouped tool steps: when a reply finishes, runs of three or more steps collapse into one line ("12 steps · read 7 files, searched 3×, ran 2 commands") that expands on click. Failed steps, terminal output and diffs stay visible; steps are shown live while the agent works.
- Progress header for tasks that take more than a moment: current activity, elapsed time, plan step ("step 3 of 6") and the task's tokens and cost.
- "Open diff" on every change the agent made opens VS Code's diff editor (the file before the change against now). Long diffs in the chat show their first 40 lines, with "Show all".
- Thread list: grouped into Pinned / Today / Yesterday / This week / Older, pin to the top, a preview line, and each thread's total tokens and cost on hover.
- Suggestions on an empty panel (explain the project, fix the N errors in the Problems panel, tests and improvements for the open file).
- Long replies get an outline of their headings and a link to their summary.
- Settings `codico.chatDensity` (comfortable / compact) and `codico.showReasoning`.

### Changed
- Thinking effort now defaults to Medium instead of High (High spends noticeably more reasoning tokens on every step); High is still one click away in the header.
- Approval cards: Allow comes first, "Allow all writes / commands this task" says what it covers, Deny comes last.
- Attachment chips show their size, and warn when a file was cut to 20,000 characters.

## 0.3.6 - 2026-10-09

### Added
- Edit and resend a message (✎ on hover): the conversation is cut back to that message and the edited text is sent; for a Plan-mode message the goal is edited. Delete (🗑) removes a message and everything after it, after a confirmation. The panel, the saved thread and the history the model sees are cut at the same point. Messages already folded into a compaction summary cannot be changed.
- Regenerate (↻) on the latest reply runs its message again and replaces the reply.
- Message times ("2m ago", full date on hover), saved with the thread so reopened conversations show when messages were sent.
- Long code blocks (over 25 lines) in finished replies are collapsed to a preview with an Expand button; the header shows the line count.
- File paths in replies (`src/app.ts:42`, or a path with a folder in plain text) and in tool steps (Reading / Editing / Written) open the file, at the line when one is given.
- Keyboard: ↑ in an empty input edits your last message; Esc stops the reply.
- While a reply streams, scrolling up to read no longer gets pulled back to the bottom; a "↓ Jump to latest" button returns to it.
- Drag and drop files onto the chat to attach them: text files as file context, images as image attachments. From VS Code's Explorer hold Shift while dragging; workspace files excluded by `.codicoignore` are refused.

### Changed
- An approved plan is saved in the thread as "✅ Plan approved — executing…", as shown live, instead of the full execution prompt.

## 0.3.5 - 2026-10-09

### Changed
- Prompt caching: requests to Claude models (direct and through OpenRouter) now ask the provider to cache the conversation, so each request in a task re-reads what was already sent at about a tenth of the price. The system prompt and tool list no longer change during a task (phase guidance is added to the conversation instead), so providers that cache automatically (OpenAI, DeepSeek, Gemini, Grok…) get cache hits too. The token counter shows the cached share. On a recorded 63-request task, billed input dropped from ~6.0M to the equivalent of ~0.9M tokens at Claude cache pricing.
- Approving a plan removes the planning turn's file reads from the context (the plan stays); the agent re-reads what it needs. About 1M fewer tokens sent on the same task.
- A tool result repeated unchanged later in a task (e.g. a file read twice) is sent only once.

### Fixed
- While a change awaited verification there was no iteration limit, so a model whose tool calls could not run (repeats blocked as a loop, phase-blocked or invalid calls) kept going forever. The task now stops after three such iterations in a row.
- Security: `fetch_url` and the browser could reach localhost and cloud metadata through IPv6 forms that embed an IPv4 address (`http://[::ffff:127.0.0.1]` — URLs rewrite it to `[::ffff:7f00:1]`, which the filter did not recognise). IPv4-mapped, IPv4-compatible, NAT64, 6to4 and Teredo addresses are now checked by their embedded address.
- Security: browser pages could open WebSocket connections to local services (WebSockets are not covered by request routing); they now go through the same network policy.
- Terminal: commands got an open input, so one that prompts (an `npx` install, `npm init`) waited until the 5-minute timeout. Commands now get no input and fail at once.
- Terminal: the model saw only the first 4,000 characters of a command's output, missing the failures and summary that test runners and builds print last (it then re-ran them). It now sees the start and, mostly, the end; past the 1 MB capture limit the end is kept too.
- Inline completions, next-edit suggestions, AI rename, inline chat and commit messages sent the selected model to OpenRouter even when it was a direct-provider model (or Ollama, where unsupported), so every request failed — on every pause in typing for completions. They now explain that the model is not supported (once, for features that run while typing) instead of sending requests.
- Superseded inline-completion and next-edit requests were never settled (one stranded promise per keystroke).
- MCP: a request from the server (such as `ping`) could be taken as the reply to one of Codico's requests, because both sides number requests from 1; the tool list then came back empty or a tool call returned nothing. Server requests are now answered (`ping`) or declined.
- MCP: writing to a server that had exited could raise an unhandled pipe error and crash the extension host.
- MCP: a server whose handshake failed was left running in the background (on every start and Refresh MCP); it is now stopped.
- MCP: tool results had no size limit, so one large result was resent with every later request of the task. Results are now capped at 20,000 characters, with a note.
- MCP: Stop now cancels a running tool call (and tells the server); calls may run up to 5 minutes instead of failing after 30 seconds.
- MCP: an invalid `.mcp.json` was silently ignored as if missing; a warning now explains why its servers did not start.
- The loop guard flagged normal work as a loop: re-reading a file after editing it, or re-running the tests after a fix, was blocked from the 4th time in a task. Repeats now only count while nothing has changed (a write resets reads, searches and commands; a command resets reads); identical writes and edits still count.

## 0.3.4 - 2026-10-09

### Fixed
- Stop was ignored while a turn was still preparing its request (reading keys, building context, `/pr` and `@agent` lookups), so the whole task ran anyway; a thread switch or Clear in that window waited for the entire task. Stop now cancels the turn from its first moment.
- A failing panel action (accepting an edit, Undo/Redo, previewing a diff, refreshing MCP) during a running task marked the agent idle, so a queued message started while the task was still running. The running task is no longer affected.
- Errors while starting a queued message or a resumed session were silently lost; they are now shown in the panel.
- Turning Edits mode on or off, or refreshing MCP servers, during a running task now takes effect when the task ends, instead of discarding its pending proposals or disconnecting a server it was calling.
- Undo, Redo and accepting an Edits-mode proposal overwrote the file even if it had changed since (hand edits were silently lost). Codico now asks before overwriting a changed file.
- Approving a write or edit applied content computed before the prompt, overwriting changes the user made while it was open. Edits are now re-applied to the current file, and a write to a file that changed is not made (the model is told to re-read it).
- Files open with unsaved changes were read and edited on disk, so the model saw stale content and saving ended in a conflict. Codico now reads the editor's buffer and writes through it.
- write_file reported a failed write (and skipped Undo) when the file was written but could not be shown as text.
- After a repeated tool call was detected, later tool calls in the same response still ran; they are now skipped.
- Non-English text and emoji could be corrupted ("�") when a character arrived split across two network chunks, in the chat and in files the agent wrote. All providers, terminal output and helper requests now decode text across chunk boundaries.
- A provider that kept the connection open but stopped sending hung the task until Stop. After 5 minutes of silence (`codico.streamStallTimeoutSeconds`) the connection is now treated as dropped and the agent reconnects.
- Undo, Redo and Edits-mode proposals used the wrong file when the model gave an absolute path or a path in another folder of a multi-root workspace (Undo wrote a stray copy; accepting failed with "Unsafe file path rejected").
- Security: a symbolic link inside the workspace (e.g. `docs -> ~/.ssh`) let tools read or write files outside it. Paths that lead outside the workspace through a link, or through a dangling link, are now refused.
- A `<think>` tag split across chunks leaked the model's reasoning into the reply as raw text.

## 0.3.3 - 2026-10-09

### Changed
- Plan mode shows the plan as a card: numbered step badges, a bold title per step with its full description underneath, and inline code and bold rendered instead of raw markdown. Description lines written under a step heading are now kept; every step and its complete text are shown. The execution tracker shows each step in full.

### Fixed
- Bold text inside a plan step no longer loses its formatting.
- Switching, creating, deleting or clearing a thread while the agent was working let the running turn write into the other thread. These actions now stop the running turn first.
- A plan queued behind another plan could run without read-only mode; queued work now starts after the previous turn has fully finished.
- Edits mode kept only the last of several edits to the same file, and could not edit a file created by a pending write; edits now build on the pending proposal.
- Approve & Execute, follow-up chips, clarify answers, Review and editor commands were silently dropped while the agent was finishing a turn; they are now queued.
- Approval diffs were empty when every change was below line 500; diffs now cover the whole file.
- Pressing Stop just before a checkpoint could leave the turn waiting for a click.
- An error after mid-task compaction could corrupt the history with empty entries.
- Stop now also cancels an in-progress compaction summary (no further request is billed and the history is left unchanged).
- The Compact button could run at the same time as a message sent while it was starting.

## 0.3.2 - 2026-10-09

### Fixed
- Plan mode: answering the planner's clarifying question started a normal agent turn that edited files before any plan existed. The answer now continues the plan, read-only, with the original goal.
- Auto-compaction during a long task could erase the user's current request (the agent then lost the goal and answered something else) and leave a tool result without its call. Compaction now keeps the current request verbatim, summarises older work with recent information first, and only cuts between complete exchanges.
- `search_files` patterns like `a|b` sent without regex mode silently found nothing; when a literal search finds nothing and the pattern is clearly a regex, it is searched as one and the result says so.
- The "resume interrupted session" banner now names the latest request, and plan requests appear as "📋 Plan: …" in saved transcripts, thread names and notifications.

### Changed
- Codico marks where its injected `[Context]` ends and the user's own text begins (`[User request]`).

## 0.3.1 - 2026-10-09

### Fixed
- Plan mode withheld Approve & Execute for valid plans whose steps were written in bold, as headings, or as "Step N:" ("No plan steps were produced"). Those formats are now recognised, and a reply ending with "Approve the plan to begin execution" is always approvable.

## 0.3.0 - 2026-10-08

### Added
- Status bar shows the running token total for the current task and, with OpenRouter, its provider-reported cost.
- `codico.taskTokenBudget` (default 0 = off): pause with Continue / Stop each time a task uses that many more tokens.
- Panel UI test suite (`npm run test:ui`) and live scenarios for native tool calls and browser automation.

### Security
- Web pages, browser text and MCP tool output reach the model inside a delimited `<untrusted_content>` block, and the system prompt declares such blocks to be data, never instructions.
- After the agent reads external content in a turn, Allow All no longer auto-approves terminal commands; each is shown again with a note.

### Fixed
- Plan mode could change code before the plan was approved: plans are now generated under Ask-mode rules enforced in code (read-only tools, no "make a code change" reminders), and nothing changes until you click Approve & Execute.
- Plan mode's Approve & Execute button could go missing, or appear on an unrelated reply. It is now tied to the plan's own reply, and is shown only when the plan has numbered steps.
- Plan requests sent while the agent is finishing a turn are queued instead of dropped; Ask mode no longer gets "make a code change" reminders.
- Replies started by the extension (CodeLens, editor commands, `/test`, …) now show the Stop button and a working status.

### Changed
- Activation is much faster: `playwright-core` is loaded only on first browser use, and the extension is bundled with esbuild (load time ~0.7 s to ~0.05 s).
- The VSIX ships only the bundle and its one runtime dependency: 121 files / 2.9 MB, down from about 1,280 files / 9 MB (earlier releases also picked up test-harness packages from the build machine).
- Licensed under MIT.

## 0.2.2 - 2026-10-08

### Fixed
- Runaway verification loop: after a file write, a model that kept ending its turn without running a check was reminded indefinitely, sending model requests without limit (2,363 in 50 seconds in a live test, until the extension host ran out of memory). The turn now ends with a visible notice after 3 consecutive reminders that get no tool call; a model that is still calling tools continues as before.
- Writing documentation or plain-text files (`.md`, `.txt`, `.rst`, `LICENSE`, `CHANGELOG`, …) no longer requires a verification step.

### Added
- Live agent test suite (`npm run test:live`, CI job `live-agent`): 22 scenarios run the real agent loop in VS Code against a local fake model server, covering file edits, security boundaries, terminal limits, provider failures and stream recovery.

## 0.2.1 - 2026-10-08

### Fixed
- Native tool calling: a model calling `clarify` as a function no longer fails with "Provider returned invalid arguments for native tool clarify". The call is shown as the interactive clarifying question and the turn waits for the user's answer.
- Native tool calls naming an unknown tool or carrying unusable arguments now return an explanatory tool result, so the model can correct the call instead of the turn ending.
- Queued follow-up messages are no longer dropped when the previous turn is still finishing (saving history, auto-compacting, or waiting on the completion notification); they run as soon as the agent is free, and Stop cancels them.
- The README logo rendered as a broken image because `media/logo.png` is corrupt; the README now uses the intact `media/logo-128.png`.

### Changed
- The completion notification no longer keeps the agent busy until it is dismissed.
- Evaluation tasks and scripts (`eval/`, `scripts/`) are no longer shipped in the VSIX.

## 0.2.0 - 2026-10-08

### Added
- Optional local ACCO provider-boundary optimization for OpenRouter requests, disabled by default and fail-open without changing Codico's canonical history, agent loop, mutations, or verification state.
- ACCO evaluation telemetry for optimization attempts, changed requests, fail-open events, input/output characters, characters saved, and latency.
- Multi-root-aware `.codicoignore` enforcement across Codico file reads, listings, searches, writes, edits, and diagnostics, with `.copilotignore` retained for compatibility.
- Centralized workspace path/security policy shared by file tools and diagnostics.
- Paired ACCO-on / ACCO-off frozen-holdout validation and regression coverage for provider optimization behavior.

### Changed
- Agent evidence access stays available through mutation and verification instead of being hard-blocked by exploration counters.
- Stream-resume overlap verification now accepts correct recovery integration through exported wrappers while preserving the same behavioral overlap contract.
- `AgentProvider` sheds duplicated workspace-path/security logic into dedicated modules and remains below the architecture budget.
- README security, ACCO, release, and workspace-policy documentation now matches the shipped behavior.

### Security
- Browser automation now fails closed on malformed URLs and rejects non-HTTP(S) schemes such as `file:`, `data:`, `javascript:`, and `chrome:`.
- Terminal subprocesses no longer inherit the full VS Code process environment; only execution/toolchain/system variables are passed through by default.
- Workspace file access is centrally confined and multi-root aware.
- The misleading no-op `FileManager.requestPermission()` API was removed.

### Validation
- Frozen paired `stream-resume-overlap` runs produced the same 5/6 success rate with ACCO enabled and disabled; in that experiment median successful-run provider tokens fell from 1,362,844 to 672,686 with ACCO enabled.
- CI continues to cover Ubuntu, Windows, macOS, a real VS Code Extension Host, VSIX packaging, and packaged-extension smoke installation.

## 0.1.1 - 2026-10-05

### Fixed
- Chat panel was unresponsive in 0.1.0: a syntax error in the webview script left every button, input and message handler unwired.

### Added
- Regression test that parses every webview script (`chat.html` inline scripts and `media/*.js`), so a webview syntax error fails CI.
- Marketplace `AI` / `Chat` categories and search keywords.

## 0.1.0 - 2026-10-05

### Added
- Provider-native tool/function calling for OpenRouter and supported direct providers, with fenced tools retained as a compatibility fallback.
- Provider-native tool-call/result history round-tripping across iterations for OpenAI/OpenRouter, Anthropic, and Gemini.
- Automatic fallback to fenced compatibility mode when OpenRouter or a direct provider rejects native tools.
- DNS-resolved and DNS-pinned `fetch_url` protection against private-address redirects and DNS rebinding.
- Browser public-network enforcement for navigation, redirects, and subresources, with explicit `codico.browserAllowPrivateNetwork` opt-in for localhost/internal apps.
- Minimal MCP child-process environment inheritance.
- Fault/integration coverage for real SSE disconnects, native tool fragments, provider serializers, browser/DNS policy, MCP environment policy, and terminal timeout/abort behavior.
- Real VS Code Extension Host activation smoke test.
- VSIX install/list smoke test in CI and release workflows.
- VSIX packaging on pull requests plus tag/manual release automation for GitHub Releases, Visual Studio Marketplace, and Open VSX.

### Changed
- Secure URL fetching, terminal process lifecycle, MCP environment policy, provider conversation serialization, workspace diagnostics, agent history mutation, Markdown rendering, and stream notice rendering are split out of the main provider/webview monoliths.
- Codico package version moves from prototype `0.0.1` to release candidate `0.1.0`.
