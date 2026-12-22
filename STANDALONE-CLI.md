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
| OpenRouter ID (e.g. `anthropic/claude-sonnet-5.5`) | OpenRouter | `OPENROUTER_API_KEY` |
| `claude-code/<sonnet\|opus\|haiku>`, `chatgpt/<model>` | your Claude Code or Codex login | the `claude` or `codex` command installed |

Save a default so a plain `codico` uses it:

```sh
codico config set model ollama/qwen3:14b
codico config set ollamaUrl http://127.0.0.1:8092   # only for a non-default local server
```

Precedence: `--model` / `--ollama-url` flags, then `CODICO_MODEL`, then `~/.codico/config.json`. The config file is user-level only on purpose: a file in a repository could otherwise send your code to a model or endpoint of the repository's choosing.

On a first run with no model set up, Codico offers the ways to get one: paste an API key (hidden, saved in `~/.codico/credentials.json`), a free model through Ollama, your Claude Code or Codex login, or another local server. `/model` lists every model this computer can use, those of OpenRouter included when it has a key; type to search it. Its last entries add an API key or another server.

If the selected model cannot be used when a chat starts (not pulled, server not running, key missing), Codico says why in plain words, lists the models this computer can use and saves your pick. If a turn later fails because of the model, it offers another model and retries the request.

**A model for each kind of work.** `/models` sets which model plans, explores, develops, tests, reviews, writes
documentation and summarises long conversations; what has none set uses the main model. For example a fast local model
explores and summarises, a strong one plans and reviews. The settings are `planModel`, `explorerModel`, `developerModel`,
`testerModel`, `reviewerModel`, `writerModel` and `summaryModel`.

**When a model fails.** When a model is down, overloaded, rate-limited, out of credit or refuses its key, Codico asks
which model goes on with the request: the ones listed in `/models` ("When a model fails"), the same one again, another,
or stop. With `codico config set fallback auto` it goes on with the next listed model by itself and says so in the
transcript, except that work on a local model never goes to a provider without asking. `off` stops, as before. The
model that stood in answers until the end of that request; the next one starts with the main model again.

## Modes

Before each chat session Codico asks how it should work in the folder; the folder's last choice is pre-selected, so Enter keeps it. Shift+Tab cycles the modes at the prompt (**Ask → Plan → Agent → Auto**), `/mode` opens the menu, and the current mode is shown before the prompt (`agent ❯`).

| Mode | What Codico does |
| --- | --- |
| **Ask** (`--ask`) | Reads and searches your code and answers questions. Cannot change files or run commands. |
| **Plan** (`--plan`) | Read-only, enforced whatever mode you came from. Writes a numbered plan naming the files affected, then asks **"Carry out this plan?"**: *Yes, with Agent*, *Yes, with Auto*, *Save it as a file* (in `.codico/plans/`, to carry out later with `/plan run`), or *keep planning*, in which case your next message revises the plan. `/plan <task>` does the same from any mode. |
| **Agent** | Edits files and runs commands, asking before each one. |
| **Auto** (`--auto`) | Agent without approvals. A warning is shown when it is turned on; use it only in folders you trust. |

Flags skip the startup question. `--allow-edits` (edit files, no commands) and `--allow-commands` remain available, mainly for scripts. Folder choices are kept in `~/.codico/workspaces.json`.

**A model for plans.** Plans can be written by another model than the one that carries them out: a strong reasoning
model plans, a fast one edits. Set it with `/model plan` (a list), `/model plan <id>`, `--plan-model <id>` or
`codico config set planModel <id>`; `/model plan off` goes back to one model. The status line names the model at work.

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

**Approvals** show the change as a colored diff and take one key:

| Key | Effect |
| --- | --- |
| **Enter** (or `y`) | Approve |
| **Esc** (or `n`) | Deny |
| **Ctrl+C** | Deny and stop Codico |
| **Tab** | Deny and say why: type what to do instead in the box; Codico reads it with the refusal and tries again |
| `v` | See all of it. A file change opens with line numbers, next to the file as it is now; a command that is too long for the card (it says how many lines are not shown) opens in full |
| `e` | Change it before it happens. A file change opens in your editor (`$VISUAL`, `$EDITOR`, VS Code, else Notepad or vi): save and close it, and your version is written. A command is put in the box to edit: Enter runs your version. Codico is told what you changed |
| `a` | On a command: choose what never asks again. This exact command or, for well-known build and test tools, the command with any arguments (`npm test *`), in this folder; or every command until Codico closes. On anything else: approve, and stop asking for that kind of action this session (file edits, MCP tools, browser actions or web pages). `/permissions` shows and changes them |

Only keys pressed after the approval appears count, one at a time, so text typed while Codico works or pasted can never approve anything. When an approval takes the place of a view or menu you were in, it waits a moment before it takes keys.

| Input | Effect |
| --- | --- |
| plain text | Ask for what you want: "add tests for utils.ts", "why does the build fail?" |
| `@path/file.ts`, `@path/file.ts:10-40`, `@src/components` | Attach a file, some of its lines, or the list of a folder's files (read through the same workspace guard as the tools) |
| Ctrl+V, or a file dropped on the terminal | Attach a screenshot or an image (see [Attaching files and images](#attaching-files-and-images)) |
| Ctrl+R | Search what you typed before |
| Ctrl+P (or F1, Alt+P) | Find any command, setting, shortcut, skill or earlier conversation |
| Ctrl+F (or Alt+/) | Search the conversation and move through it |
| `!git status` | Run a command yourself; its output is shared with your next message |
| `/` | Open the command menu |
| line ending in `\` | Continue the prompt on the next line |
| Tab | Complete `/commands`, project skills, `@agents` and file paths |
| Shift+Tab | Switch mode |
| typing during a turn | Message Codico while it works (see below); `!command` runs at once |
| Esc | Stop the turn (when the box is empty) |
| Esc Esc | In the empty box: go back to before an earlier request (`/rewind`). With text in the box: clear it |
| Ctrl+O | The latest step in full: what a command printed (also while it runs), a file that was read, a diff |
| Ctrl+G (or Alt+G) | The agents at work (`/team`) |
| Ctrl+B (or Alt+S) | Tasks, changed files and context at a glance, or in the panel beside the conversation (see [Finding your way](#finding-your-way)) |
| Alt+M | The next of your favourite models |
| Ctrl+T | Codico's task list, pinned above the box while it works: one line, or all of it |
| Ctrl+C | Interrupt the turn; at an empty prompt, press twice to quit (`exit` also quits) |

**While a command runs**, the last lines it prints are shown above the box; when it ends, its result goes into the
transcript and Ctrl+O has all of it. A command is stopped after two minutes: `codico config set commandTimeout 600` gives it
ten.

**Questions.** When Codico needs a decision that is yours, it asks and offers the answers as a menu: Enter takes one, Space
marks several where more than one can apply, and "Something else…" (or Esc) lets you type your own. In `codico agent` runs
nobody can answer, so it decides for itself and says what it assumed.

When a reply reaches the model's output limit, Codico runs none of its tool calls (one may be unfinished) and asks the model to continue in smaller steps; after three cut-offs in a row it stops and says so. While the model thinks, the spinner shows the last words of its thinking when the model shares them.

**Typing.** Ctrl+J (or Alt+Enter, or `\` then Enter) starts a new line in the message, and the box grows to show it; ↑↓
move between its lines, then through history. Pasted text stays one message. Typing `/` lists the matching commands
under the box and `@` the matching files and agents: ↑↓ to choose, Tab or Enter to take one, Esc to hide the list. `?` in
the empty box lists every shortcut. Ctrl+R searches what you typed before, in any folder: type a few words, ↑↓ to choose,
Enter to put it in the box. Ctrl+L clears the screen, Ctrl+Z goes back to the shell for a moment (`fg` returns; not on
Windows), Ctrl+D quits.

**The status line** under the box shows the mode and the keys that apply now; on the right, what this conversation
changed in your files (`+12 −3`), how full the model's context window is (`context 34%`), the model and the git branch.
File changes appear in the transcript as diffs (`Updated app.js · +1 −1` and the changed lines), tables as aligned
grids, and Mermaid diagrams as drawings: flowcharts (`graph` or `flowchart`, top to bottom or left to right, with their
shapes and the words on their arrows) and sequence diagrams (who takes part, what passes between them, notes, loops). A
diagram too wide for the terminal is drawn narrower or the other way round, and one it cannot draw (another kind, or
still too wide) shows as its code. A request that changed files ends with a line saying so: `2 files changed · +12 −3 · /diff last to review ·
/undo to put them back`. While Codico works through a task list, the list stays pinned above the box (one line;
Ctrl+T shows all of it), and the transcript shows it in full once, then one line per update. When a rule file starts to
apply, the transcript says so: `Rule applied: .codico/rules/api.md (for src/api/users.ts)`.

File paths in the transcript are links: Ctrl+click (or click, depending on the terminal) opens the file in VS Code when
it is installed, else with the file's default app. `codico config set links vscode|file|off` chooses.

**Notifications.** The terminal tab's title says what Codico is doing, and Windows Terminal shows progress on the tab.
With `codico config set notify true`, Codico also notifies you (the bell and a desktop notification) when an approval is
waiting, when a long task ends (with its last words), and when a command has been running for 30 seconds. Terminals that
show notifications themselves (iTerm2, WezTerm, ghostty, kitty) get theirs; elsewhere it is a Windows toast, a macOS
notification or `notify-send` on Linux.

**The input box** stays pinned to the bottom of the terminal, as in Claude Code: the spinner above it, the mode and the keys you can press below it, and everything Codico prints scrolling above. You can type at any time, including while Codico works. Enter sends the message, and Codico reads it at its next step (if the turn ends first, it runs as the next request). `!command` runs at once and Codico sees its output; `/commands` run when the turn ends. Esc, or Ctrl+C on an empty box, stops the turn (Ctrl+C first clears what you typed). If an approval comes up, it takes the keyboard and your draft comes back afterwards.

When a task needs more than its step budget (50 model requests per turn by default; `--max-steps`, or `codico config set maxSteps`), Codico asks **"Keep going?"**: Enter continues where it stopped, Esc stops.

`/effort` (or `--effort low|medium|high`, or `codico config set effort high`) sets how hard models that reason think before they answer: Claude, OpenAI's reasoning models, Gemini, DeepSeek, local thinking models, and the models of a Claude Code or Codex login. `medium` is the default; `high` suits hard bugs and design work, `low` quick questions. The status line shows the level when it is not `medium`.

On Windows, commands run in `cmd.exe`; the model is told so, and output in the console's code page (accented messages from `cmd.exe` and `dir`) is decoded correctly.

### Finding your way

**Ctrl+P** opens one list of everything: commands, settings, themes, modes, shortcuts, skills, favourite models and earlier
conversations. Type a few letters to narrow it, Enter to choose. It also opens while Codico works; what it prints, or needs
approval for, waits until the list closes.

**The conversation in full screen** (Ctrl+F to search it, Ctrl+O for the latest step) shows what you asked, the answers and
every step folded to one line. **`/diff`** shows changes the same way, and `/help` the help. In these views:

| Key | Effect |
| --- | --- |
| ↑↓, PgUp PgDn, Home End | Scroll |
| `/` | Search: type, Enter, then `n` and `N` for the next match and the one before. A step that holds the text opens |
| ← → | The previous or next message (conversation) or change (diff) |
| Tab, Shift+Tab | The next step or file, or the one before |
| Enter | Open or fold it |
| `a`, `c` | In the conversation: open every step; copy the chosen step's output, or the latest answer |
| `s`, `e` | In a diff: before and after side by side (from 70 columns); open the file's diff in VS Code |
| Esc | End the search, or close |

What Codico does meanwhile keeps coming in, and an approval closes the view.

**`/copy`** copies the latest answer, `/copy code` only its code. Over SSH, and where the system has no clipboard tool, the
terminal is asked to do it.

**Layouts.** `/layout` chooses how the chat uses the terminal, and keeps the choice:

| Layout | What it is |
| --- | --- |
| Compact (default) | The conversation in the terminal itself: it scrolls, selects and stays there as any program's output does |
| Standard | A screen of its own: the conversation, and beside it a panel with the model and how full its context is, Codico's tasks, the changed files and what is waiting |
| Advanced | The same, with every step and how long it took |
| Automatic | Standard when the terminal has 120 columns and 30 rows or more at the start, else Compact |

In Standard and Advanced, PgUp and PgDn or the mouse wheel scroll the conversation, and End goes back to the latest. Ctrl+B
(or Alt+S) gives the panel the keyboard: ↑↓ choose a changed file or a step, Enter opens it, Esc goes back; once more hides
the panel. A click opens them too. The terminal then selects text with Shift held (Option on macOS), and
`codico config set mouse false` leaves the mouse to the terminal altogether. When Codico ends, the conversation is printed
to the terminal, so it stays in its history.

The panel needs 100 columns. In a narrower terminal, and in the Compact layout, Ctrl+B shows the same in full screen
(also `/overview`). To make the panel wider or narrower, drag its edge (the line between it and the conversation) with
the mouse, or set its share of the width: `codico config set panelWidth 35` (15 to 60 percent). The conversation keeps
at least 60 columns, and the width is kept for the next sessions.

**Colours.** `/theme` tries them on as you move through the list: Codico, Light, High contrast, Colour-blind friendly (added
is blue and removed is orange), Amber, Violet and Plain (bold and dim only). Without a choice, Codico asks the terminal
for its background and takes Light on a light one. `codico config set accent "#ff8800"` sets an accent of your own.
`NO_COLOR` and `--no-color` turn colours off.

**Shortcuts of your own.** `/keys` lists the shortcuts and gives any of them another key (kept in `~/.codico/keys.json`; an
empty list there turns one off). VS Code's terminal keeps Ctrl+P, Ctrl+F, Ctrl+B, Ctrl+J and F1 for the editor, so the hints
there name the other keys: Alt+P, Alt+/, Alt+S and Alt+Enter.

**Settings.** `/settings` shows them all with their values and changes them, for now and for later sessions;
`/settings maxSteps` goes straight to one. They are the ones of `codico config`.

### Commands

| Command | Does |
| --- | --- |
| `/model [id]` | Choose the model from a list (or set it by ID); keeps the conversation and saves it as the default. Type to filter; Tab marks a favourite ★, which is then listed first and reached with Alt+M |
| `/model plan [id\|off]` | The model that writes plans (see [Modes](#modes)) |
| `/effort [low\|medium\|high]` | How hard the model thinks: chosen from the list it becomes the default, typed it is for this session |
| `/mode [ask\|plan\|agent\|auto]` | Switch mode |
| `/plan <task>` | Plan read-only, then approve the plan to carry it out |
| `/plan run [file]` | Carry out a saved plan (without a file: choose one of `.codico/plans/`) |
| `/review <task>` | Review code for bugs and risks (with the reviewing model, when one is set) |
| `/team <task>` | Let several agents work on it at the same time (see [Agents that work at the same time](#agents-that-work-at-the-same-time)) |
| `/agents` | The agents: what each does, its changes, a message, stop, bring its work in (Ctrl+G) |
| `/models` | A model for each kind of work, and what happens when a model fails |
| `/diff [last\|git] [paths] [--print\|--editor]` | What changed in the files: in this conversation, in the last request, or uncommitted in git. Opens in full screen; `--print` puts it in the transcript, `--editor` opens the files side by side in VS Code |
| `/find [words]` | Search the conversation, and move through it |
| `/copy [code]` | Copy the latest answer, or only its code |
| `/overview` | Tasks, changed files, context and tokens at a glance (Ctrl+B) |
| `/layout [compact\|standard\|advanced\|auto]` | Show them beside the conversation, or not |
| `/palette` | Find any command, setting, shortcut or conversation (Ctrl+P) |
| `/theme [name\|auto]` | Choose the colours |
| `/settings [name]` | See and change Codico's settings |
| `/keys` | Choose the keys for the shortcuts |
| `/init` | Write an `AGENTS.md` that explains the project to agents (needs Agent) |
| `/new`, `/clear` | Start a new conversation |
| `/sessions`, `/resume [id-prefix\|last]` | List or reopen saved conversations (`codico -c` continues the latest) and show their latest part again; the `/resume` list shows favourites first and filters as you type |
| `/undo` | Put files back as they were before the last request that changed some (again: the one before) |
| `/redo` | Take back the last `/undo` (or the files of a `/rewind`) |
| `/rewind` | Go back to before an earlier request: files, conversation or both (Esc Esc; `/checkpoints` also works) |
| `/permissions` | Choose what Codico may do without asking, for the session or as the folder's default, and the commands that are always allowed |
| `/rules` | The instruction and rule files, which apply now, and turning one off for this folder |
| `/newrule [what]` | Turn a correction or a preference into a rule file |
| `/compact` | Summarise the conversation into a new session to free up context |
| `/status`, `/cost` | Model, plan model, mode, what is approved without asking, changes, session, token use and cost (when the provider reports it) |
| `/skills` | Project agents and skills |
| `/mcp` | MCP servers: status, tools, log, restart, sign in or out, on or off for this folder |
| `/verbose` | Print tool output in full as it comes, or shortened (also `--verbose`); Ctrl+O opens it in full at any time |
| `/help`, `/exit` | Short help; quit |

### Undo, rewind and diffs

Before each request that may change files (Agent and Auto modes), Codico records the folder in a git repository of its
own under `~/.codico/checkpoints` (your project's `.git` is never read or written; git must be installed). `/undo` lists
the files that changed since, asks, and puts them back: files the request created are deleted, deleted files come back,
changed files are reverted. Requests that changed no file are passed over. `/undo` again goes one request further back,
and `/redo` takes the last undo back. Codico is told what was undone, so it does not rely on changes that are gone.
Checkpoints older than a week are removed.

**`/rewind`** (or Esc twice in the empty box) lists the requests of the conversation, newest first (type to filter),
and goes back to before the one you choose:

- **Files and conversation**: the files as they were then, and the conversation as it was: the request and everything
  after it are forgotten. The request comes back in the box, so you can change it and send it again.
- **Conversation only**: the same, but the files stay as they are (Codico is told to read them again).
- **Files only**: the files go back; the conversation stays, and Codico is told which files changed.

`/redo` takes back the files of a rewind. After `/compact`, the conversation before the summary can no longer be gone
back to; its files still can.

**`/timeline`** shows what each request did, in time: when it was sent, how long it took and the tokens it used, and
under it each step with when it started, how long it ran and a bar along the request's time, so the slow steps and
the steps that ran together stand out. Reviews, checks that passed and model switches are there too. Tab goes from
request to step, Enter opens a step's output or diff (or folds a request), `c` copies a step's output, and `r` goes back
to before a request, as `/rewind` does. The timeline is saved with the conversation: it is still there after
`codico -c`, and `codico history replay <id>` plays the conversation again in the terminal as it happened, ten times
as fast (`--speed 4` for slower, `--speed 0` for all at once).

**`/diff`** shows what this conversation changed in the files, in full screen with line numbers, and leaves a count per
file in the transcript. `/diff last` shows the last request's changes, `/diff git` everything uncommitted in git (with
untracked files), and paths narrow any of them (`/diff src/api`). `--print` puts the diff in the transcript instead, and
`--editor` opens each changed file side by side in VS Code (as it was, and as it is now). [Finding your
way](#finding-your-way) lists the keys.

### Attaching files and images

`@path/file.ts` (or `@path/file.ts:10-40`) attaches a file's text. `@src/components` attaches the list of a folder's files.
A name with spaces goes in quotes: `@"my file.ts"`. The list under the box finds files by any part of their name, also with
letters left out (`@usercard` finds `UserProfileCard.tsx`). A file of the project dropped on the terminal becomes an `@`
mention.

**Images** (png, jpg, gif, webp, up to 5 MB, five in one message) are for models that can see them:

- `@screenshot.png` attaches an image of the project.
- **Ctrl+V** attaches the image on the clipboard, such as a screenshot. Use Alt+V where the terminal keeps Ctrl+V for
  itself. On Linux it needs `wl-clipboard` or `xclip`.
- An image file dropped on the terminal is attached, also from outside the project.

A pasted or dropped image appears as `[Image #1]` in the message; Backspace takes it out. Images cannot be sent through a
Claude Code or Codex login: Codico says so and sends the text.

### Agents that work at the same time

`/team <task>` lets Codico lead other agents: it splits the task into parts that can be done at the same time, starts
an agent for each, waits for them, reads their reports, has their work reviewed and brings it into the project. Each
agent has a role: **developer**, **tester**, **writer**, **explorer** (reads and reports) or **reviewer**.

- An agent that writes works in a copy of the project of its own, taken as the folder is at that moment, uncommitted
  work included. Agents never change the same files at once, and nothing reaches your files until its work is brought
  in. Copies are made in Codico's checkpoint store: the project's `.git` is not used, and a copy has nowhere to push to.
- Installed packages (`node_modules`, `.venv`) are linked from the project into each copy, so tests run at once.
  Files that hold secrets, such as `.env`, are not copied.
- Agents change files in their copy without asking. Their commands ask as Codico's own do, naming the agent, and
  bringing an agent's work in asks too (`v` shows it with line numbers). In Auto mode nothing asks.
- Work comes in file by file. A file that changed in the project meanwhile is merged; when changes meet on the same
  lines, nothing is written, the agent's copy gets the current state with the conflicts marked, and the lead asks
  it to resolve them. `/undo` takes back what came in, like any other change.
- **Ctrl+G** (or `/agents`) lists the agents: see what one does, its changes, tell it something, stop it, or bring its
  work in yourself. Above the box, a line for each agent at work says what it does; the side panel of the Standard and
  Advanced layouts has them too, with the files each changed.
- Work that was not brought in when the conversation ends is kept as a patch in `~/.codico/agents`, and Codico says
  where (`git apply` brings it in).

`codico config set maxAgents 6` lets up to 6 work at once (4 by default; 8 at most). With
`codico config set team auto`, Codico may start agents without `/team` when a task has parts that can be done at the
same time. `codico agent --team "<task>"` does the same in a script; with `--json`, an `agent` line says how each ended.
Agents need git to be installed.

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

When stdout is not a terminal, `codico agent` prints plain text, and `--json` output has no streaming events (`delta`,
`toolOutput`): what they carry comes whole in the events after them.
With `--json` the last line is a `run_result`: `ok`, the final answer (`text`), `error`, `durationMs`, the model, the
session, the verification status and the token use (and `costUsd` when the provider reports it). Colors follow
`NO_COLOR`, `FORCE_COLOR` and `--no-color`. Piped input is read when standard input is a pipe or a file; `--no-stdin`
skips it (for a CI runner that leaves standard input open).

| Option | Effect |
| --- | --- |
| `--timeout <seconds>` | Stop the task after this long (it ends as failed, saying so) |
| `--command-timeout <seconds>` | Stop a single command that runs longer (default 120; `codico config set commandTimeout 600` keeps it) |
| `--system <text>` | Add instructions to the system prompt |
| `--compaction <auto\|off>` | Summarise long conversations to fit the model's window (default `auto`), or never |
| `--allow-hooks` | Run the project's hooks without asking about each |
| `--worktree` | Work in a new git worktree of the repository (under `~/.codico/worktrees`), so your checkout stays as it is; commit there, or remove it with `git worktree remove` |
| `--background` | With `codico agent`: start the task as a background job and return at once |
| `--team` | With `codico agent`: lead other agents, each in a copy of the project |
| `--cwd <directory>` | Work in this folder instead of the current one |
| `--mcp-config <file>` | Read the MCP servers from this file instead of `.mcp.json` (with `--allow-mcp`) |
| `--browser-path <file>` | The Chrome or Chromium program that `--allow-browser` uses |
| `--allow-desktop` | Let Codico read and use other applications' windows; each step asks (see Desktop control) |
| `--allow-web` | Let Codico search the web and read pages; each request asks (`/web` does the same in the chat) |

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
codico history                  # this folder's conversations: favourites (★) first, then the newest (--json, --limit n)
codico history --starred        # favourites only
codico history search oauth callback          # conversations that mention all of these words, with the line that does
codico history star <id>        # mark a favourite (unstar takes it back)
codico history show <id>
codico history replay <id>      # play it again as it happened, faster (--speed 4, --speed 0: all at once)
codico history export <id> -o review.html     # or a .md name for Markdown
codico history rename <id> "Login page"
codico history delete <id>
codico --resume <id>            # continue one; codico -c continues the latest
```

An id can be shortened to its first characters. Starring or renaming a conversation does not make it the latest.

Continuing a conversation shows the latest part of it again, and `/rewind`, `/undo` and `/diff` know what it did before
(the files for a week, as long as checkpoints are kept).

### API keys, local models, MCP servers and skills

```sh
codico setup                    # choose how Codico runs: an API key, a free local model, a login, another server
codico auth                     # choose a provider and type its key (hidden); saved in ~/.codico/credentials.json
codico auth set deepseek <key>  ·  codico auth list  ·  codico auth remove deepseek

codico local                    # models on the local server (Ollama, or any OpenAI-compatible server)
codico local recommend          # what this computer has, and the models that suit it
codico local bench qwen2.5-coder:7b   # how fast it reads and writes here, and whether it calls tools
codico local pull qwen2.5-coder:7b    # download into Ollama, with progress
codico local use qwen2.5-coder:7b     # make it the default model
codico local rm qwen2.5-coder:7b

codico mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
codico mcp add docs https://example.com/mcp --header "Authorization: Bearer ${DOCS_TOKEN}"
codico mcp login docs           # sign in to a remote server in the browser (OAuth); logout forgets the tokens
codico mcp list  ·  codico mcp remove files

codico skill add owner/repo     # every folder with a SKILL.md in that repository (--global: for every project)
codico skill list  ·  codico skill remove <name>

codico update                   # the latest npm release, or pull and rebuild a git checkout
```

Saved keys are used when the environment has none (an environment variable wins). The key file is readable only by
you. Skills are instructions the agent reads: look through what you install.

**Which local model?** `codico local recommend` looks at the computer: its memory, and its graphics cards with their
own memory (NVIDIA through `nvidia-smi`, AMD and Intel on Linux, Apple's shared memory, Windows' video controllers).
It lists the models for code that run on it, fast on the graphics card or slower on the processor, marks the one to
start with, and names those that are too large. On a processor, a mixture of experts such as `qwen3-coder:30b` is
quick enough where it fits, since few of its weights work at a time. The first-run setup and `codico setup` offer the
same choice when Ollama has no model yet, and `codico doctor` names the model that suits the computer.
`codico local bench` loads a model and measures it:
- the time it takes to load, and how much of it is on the graphics card;
- how fast it reads a prompt and writes an answer, in tokens a second;
- whether it calls tools natively;
- a verdict: 20 tokens a second or more is fast enough to work with.

With another server (LM Studio, llama.cpp), it measures the time to the first word and the speed after it.

**MCP servers** can be local commands (stdio) or remote URLs (streamable HTTP; `${VARIABLE}` in a header is read from
the environment). They start with `--allow-mcp`, or from the chat: `/mcp` offers to start the folder's servers. Each
start and each tool call asks first. `/mcp` lists every server with its state (connected, failed, not approved, needs
sign-in, off) and, for one, shows its tools and its log (what it wrote to stderr, and its errors), restarts it, starts
it, signs in or out, or turns it off for this folder (it then no longer starts here; `/mcp` turns it back on).

A remote server that answers 401 needs a sign-in: `/mcp` (or `codico mcp login <name>`) opens its sign-in page in the
browser. Codico follows the MCP authorization flow: it finds the server's authorization server, registers itself there,
signs in with PKCE through a one-time address on `127.0.0.1`, and keeps the tokens in `~/.codico/mcp-auth.json`
(readable only by you), refreshing them when they expire. A server that does not let applications register needs its
token as a header instead (`--header "Authorization: Bearer …"`).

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

Such a rule joins the instructions once the conversation reads, changes or mentions a matching file, and the transcript
says so (`Rule applied: …`). Project rules come after global ones, so they win a conflict.

`/rules` lists every instruction and rule file Codico found, whether it applies now (and for which file), and turns one
off or on for this folder (saved in `~/.codico/workspaces.json`, not in the project). `/newrule` turns a correction or a
preference into a rule file: say what Codico should always (or never) do (`/newrule use pnpm, never npm`), and the model
writes the rule from that and the conversation; you read it, then save it for this project (`.codico/rules/`) or for
every project (`~/.codico/rules/`), or not at all.

Hooks are commands a project runs around the agent's edits and commands, declared in `.codico/hooks.json` (the same
file the editor extension uses): `beforeEdit` and `beforeCommand` can refuse (a non-zero exit), `afterEdit` and
`afterCommand` report back to the agent (a formatter, a linter). A cloned project could put any command there, so each
hook runs only once you allowed it: asked once per hook in the terminal (remembered for the folder, even in Auto mode),
or all of them with `--allow-hooks`. Without a terminal or that option, hooks do not run.

`codico config list|get|set|unset` manages `~/.codico/config.json` (`model`, `planModel`, `ollamaUrl`, `maxSteps`, `commandTimeout`, `effort`, `verbose`, `notify`, `links`); `codico --version` prints the version.

### What Codico may do without asking

In Agent mode every change and command asks first. `/permissions` lists the kinds of action that can be approved
without asking: file edits, read-only commands, all commands, MCP tool calls, browser actions, and web pages and
searches. Enter turns one on or off for the session; *Save as this folder's default* keeps the choice for each session in
the folder (in `~/.codico/workspaces.json`). `a` on the approval of a file edit, an MCP call, a browser
action or a web page does the same as turning that kind on for the session.

**Remembered commands.** `a` on a command can also allow just that one in this folder: exactly as written, or for
well-known build and test tools with any arguments (`npm test *`). Such a rule covers more arguments to that program and
nothing else: `npm test; rm -rf ~`, `npm test | sh` and `npm test > file` still ask. The rules are kept in
`~/.codico/workspaces.json`, never read from the project, and `/permissions` lists, adds and forgets them. In a request that
has read web, browser or MCP content they ask again, because such content could try to steer the command.

**Read-only commands** are the ones that can only look: `git status`, `git diff`, `git log`, `git show`, listing branches
and tags, `ls`, `dir`, `cat`, `head`, `grep`, `rg`, `find` and the like, and `--version` of the usual tools. The check is
narrow on purpose: it knows a list of programs and, for each, the options that only look, and everything else asks. So a
command asks when it chains or redirects (`;`, `&&`, `|`, `>`), expands variables or substitutes commands (`$`, `%`,
backticks), has an escaped character (`\`), an option it does not know or a shortened one (`--outp` for `--output`), or a
wildcard outside quotes where file contents would be printed (`cat *.js`). It also asks when it names a file outside the
folder (an absolute path, `..`, `~`, or a link that leads out), a secret (`.env`, keys, `.ssh`, credentials) or a file kept
from Codico (`.codicoignore`, `.copilotignore`), searches files the project ignores (`grep -r`, `rg --hidden`), runs in
another repository (`git -C`), or would run a program that the project brings.

## How the agent works on a change

- Ask about a concept or identifier with `search_code`. The CLI ranks code by query terms and definitions, then shows source ranges, importers and possible tests. Test suggestions come from imports and file names. They do not prove coverage. Use `search_files` for exact text or a regular expression.
- `search_files` and `find_files` use [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) when it is installed: they are fast in large projects and leave out what `.gitignore` lists, like the editor's search. Without it, a built-in search looks at up to 100,000 files and folders and says when it stopped before the end. A glob without a folder (`*.ts`) matches in every folder, and `*.{ts,tsx}` picks either. Secrets (`.env*`, `.npmrc`, `.ssh`…), `.codicoignore` and `.copilotignore` stay excluded either way, and an `rg` inside the project is never used.
- The first ranked search builds an in-memory index. Further searches check for changes and reuse unchanged files. The index covers up to 5,000 files, 200,000 bytes per file and 30 million characters in total. Large or generated files can be absent.
- The agent can show a checklist for multi-step work. It runs up to four independent read tools together and shares duplicate results within a read batch. Writes, commands and approval prompts run in sequence. Repeated identical calls are limited.
- With a known context window, the agent budgets roughly 35% for tool output. It trims oversized results in the request sent to the model. Saved sessions keep up to 300 messages and skip incomplete tool exchanges at the start.

### Language servers

Where a language server is installed, Codico starts it the first time the agent changes or asks about a file of
its language, after asking you once a session. Then:

- After each `write_file` and `edit_file`, the result the model reads ends with the errors the server sees in that
  file, and in other files the change broke, so it fixes them in the same request. The transcript adds them to the
  change: `Updated src/main.ts · +1 −1 · 1 error`.
- The agent has an `lsp` tool: `definition`, `references` (every place a symbol is used), `hover` (its type and
  documentation), `symbols` (a file's outline), `diagnostics` (a file's errors and warnings) and `rename`, which changes
  every file at once after one approval.

| Language | Servers, in order of preference |
| --- | --- |
| TypeScript and JavaScript | `typescript-language-server` (with TypeScript 6 or older, in the project or installed beside it), `vtsls`, `tsc --lsp` (TypeScript 7), `tsgo` |
| Python | `pyright-langserver`, `basedpyright-langserver`, `pylsp` |
| Go | `gopls` |
| Rust | `rust-analyzer` |
| C and C++ | `clangd` |

The first one installed that can serve the project is used, and one that does not start gives way to the next. A
server is looked for on your PATH, never in the project's folders, so that a cloned repository cannot choose the
program that runs. A server reads the project and may run its tools (`typescript-language-server` uses the project's
own TypeScript), which is why it is asked like a command.

| Setting | Effect |
| --- | --- |
| `codico config set languageServers ask` | The default: asked once a session for each language |
| `codico config set languageServers auto` | Started without asking, in the sandbox where there is one |
| `codico config set languageServers off` | No language servers |

In Auto mode and with `--yes` a server starts without asking, in the sandbox where there is one. `codico doctor` lists
the servers it finds and says how to install one for the languages of the project (for TypeScript:
`npm install -g typescript`, whose version 7 serves editors itself, or `npm install -g @vtsls/language-server`);
`/status` shows which run. The SDK takes them as `languageServers: new LanguageServers(folder, permit)`.

### A review of each change

A request that changed code ends with a review (`codico config set autoReview off` turns it off). The reviewer model
(`reviewerModel` in `/models`; the main model when none is set) reads the request, Codico's answer, the checks that ran
and the whole change, from each file as it was before the request to now. The problems it finds go back to Codico,
which fixes them or says why one is not a problem; a last review then says what is left, and the answer ends with
it. The transcript shows each review (`● Review · 1 problem · Codico fixes it`, then `No problems found`).
Documentation-only changes are not reviewed. Each review is one more request to the reviewer model and counts in the
request's budget. `/review` still reviews the changes when you ask. The SDK takes
`autoReview: { model, rounds }`, and reviews only when given it.

On Codico's coding eval (30 tasks twice, Claude Haiku 5.5), the review cut the answers that presented unfinished work as
done from 4 of 50 to 1 of 40, and solved 58 of 60 tasks instead of 56, for about twice the requests and time
(`eval/README.md`). Turn it off when speed matters more than that.

### How to interpret verification

After a successful code change through `write_file` or `edit_file`, the agent tracks recognized checks in that turn. A check is a test command (`npm test`, `pytest`, `node --test`, a test script by its name such as `node test.js`, `python3 tests/test_app.py` or `./test.sh`), a build, type check or lint, or a `browser_expect` on the page. A new edit invalidates older passes. If commands are allowed and the model tries to finish early, Codico can ask it to verify the change or repair a failure, once per status within the step limit. A declined check suppresses further reminders. Command permissions still apply.

The SDK exposes `agent.lastVerification` and a `verification` event. In `--json` output, read the event's `report.status`, `files`, `checks` and `note`.

| Status | Meaning |
| --- | --- |
| `passed` | Recognized checks passed after the latest edit. Look for a check of kind `test` to distinguish a test run from a build or type check. |
| `failed` | A check failed on the latest edit. A one-shot CLI run exits with code 1. |
| `unverified` | Evidence is missing or inconclusive. This includes a previously failing check that has yet to pass on the new edit. |

A zero exit code alone does not establish test coverage. For automation that requires tests, require a passing report with a passing test check. The tracker cannot infer every change made through shell commands or external tools. It skips documentation-only edits and resets for each new request.

## Permissions and security

In Ask and Plan the model is not given any tool that changes files or runs commands. In Agent, every edit and command needs your approval, except the kinds of action and the commands you chose to approve without asking (`/permissions`, or `a` on an approval). Starting an MCP server and running a project hook always ask. In Auto and with `--yes`, approvals are skipped. In CI and other non-interactive runs, modifications are denied unless you combine a permission flag (`--allow-edits`, `--allow-commands`) with `--yes`, or use `--auto`.

In every mode, the standalone host prevents workspace path traversal, denies access to `.git`, `.env*` and other protected locations, honors `.codicoignore` and `.copilotignore` (reloaded before workspace tools run), rejects symlink traversal, and truncates tool output.

### The sandbox

A command that runs without anyone approving it (Auto mode, `--yes`, a command you always allow, an agent of `/team`
in Auto mode) runs in the operating system's sandbox: bubblewrap on Linux, the built-in sandbox on macOS. It can read
the machine, but write only in the project (an agent: in its copy), in package caches (`~/.npm`, `~/.cache`,
`~/.cargo`…) and in temporary folders, and it cannot read the folders that hold keys (`~/.ssh`, `~/.aws`, `~/.gnupg`…).
A command you approve on its card runs as you would run it yourself. The transcript marks a confined command
(`· in the sandbox`), and when one fails because of it, Codico is told so and says what the command needed.

| Setting | Effect |
| --- | --- |
| `codico config set sandbox unattended` | The default: commands nobody approved run in the sandbox |
| `codico config set sandbox always` | Every command, approved or not; where there is no sandbox, commands do not run |
| `codico config set sandbox off` | No sandbox |
| `codico config set sandboxNetwork false` | Confined commands cannot reach the network |
| `codico config set sandboxWritable "~/.local, /opt/data"` | More folders confined commands may write to |

Windows has no sandbox Codico can use, and on Linux it needs bubblewrap (`sudo apt install bubblewrap`). Where there is
none, commands that run without asking have your account's rights, and Auto mode says so when it starts;
`codico doctor` shows which applies. Commands that need what the sandbox keeps away (Docker, `git push`, a global
install) fail in it: approve them on their card, or turn the sandbox off. The settings are yours only: a project
cannot change them.

### Budgets

| Setting | Effect |
| --- | --- |
| `codico config set tokenBudget 500k` | The most tokens one request may use |
| `codico config set costBudget 2.5` | The most dollars a session may cost, where the provider reports costs |
| `codico config set agentTokenBudget 300k` | The most tokens one agent of `/team` may use for its task |

When a request reaches its budget, Codico stops before its next step and asks whether to keep going: another budget's
worth, or stop. An agent of `/team` that reaches its own stops and the lead is told; a message from the lead gives it
another. The side panel shows the session's cost against its budget.

## Cross-platform tests

CI already runs the main Node.js suite on `ubuntu-latest`, `windows-latest` and `macos-latest`; the standalone tests are added to that suite, the chat itself included (in a simulated terminal, with a fake local model). No platform-specific shell scripts are needed for installation or invocation. Terminal commands are launched with Codico's existing `terminalProcess` implementation, which uses the appropriate Windows or POSIX shell.

## Additional standalone capabilities

The current implementation includes workspace-scoped persistent sessions (`--resume last`, `/sessions`, `/resume`, `/new`),
project instructions (`AGENTS.md`, `.codico/instructions.md`), project agents and skills,
approval-gated MCP servers (`--allow-mcp`, or started from `/mcp`), approval-gated external web fetch and search (`--allow-web`),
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

**Remaining gaps:** The standalone CLI does not replicate VS Code's interactive debugger, chat-app connectors, or
the editor-backed automation watcher (`codico schedule` covers timed tasks). Definitions, references, hover and renames
come from a language server where one is installed ([Language servers](#language-servers)); without one, `lsp_symbol`
falls back to a lexical search. Therefore, this is not complete VS Code feature parity.

For browser automation, private-network and localhost navigation are disabled by default. Pass `--allow-browser --browser-local` only for trusted local development servers; browser interactions still require approval.

**Web search.** `codico --allow-web`, or `/web` in the chat (`/web off` takes it back), gives the agent `web_search`
and `fetch_url`, to read official docs and package pages instead of relying on memory. Each request asks first; `a` on one
allows them for the session. Searching is free:

| Engine | How to use it |
| --- | --- |
| DuckDuckGo | The default: no key, no setup. It sometimes declines automated searches. |
| SearXNG | A search engine you run yourself, free and without a key, which asks many others: `codico config set searxngUrl http://localhost:8888` |
| Brave Search | An API key in `BRAVE_SEARCH_API_KEY` (Brave has had a free plan with a monthly quota) |

`webSearch` chooses one (`codico config set webSearch searxng`); on `auto`, the default, a search goes to your SearXNG
if its address is set, else to Brave if there is a key, else to DuckDuckGo. `/status` says where searches go.

To run SearXNG with Docker, allow its JSON format, which is off by default, then start it:

```sh
mkdir -p ~/searxng && cat > ~/searxng/settings.yml <<'YAML'
use_default_settings: true
server:
  secret_key: "change-me-to-something-random"
  limiter: false
search:
  formats: [html, json]
YAML
docker run -d --name searxng -p 8888:8080 -v ~/searxng:/etc/searxng searxng/searxng
codico config set searxngUrl http://localhost:8888
```

Codico reaches your SearXNG at that address even on this machine; fetching a page still refuses local addresses. In
VS Code, set `codico.webSearch` to `searxng` and `codico.searxngUrl` to its address.

**Checking a web app.** With commands allowed and `--allow-browser`, the agent can check its work in the page:

- **`app`** starts the project's dev server in the background (`npm run dev`, `python3 -m http.server 8000`). It waits until the address answers, keeps the server running until it is stopped or Codico ends, gives its recent log (`app logs`), and stops it (`app stop`). Starting it is asked like any command, and nobody approves it in Auto mode, it runs in the sandbox. The browser may open the address of an app Codico started, without `--browser-local`; `/status` lists the apps that run.
- **Errors on the page.** Each browser step reports the console errors and uncaught exceptions the page showed since the step before.
- **Dialogs.** A step that opens `prompt()`, `confirm()` or `alert()` can answer it: `dialog` is the text for a prompt, `true` to accept a confirm, or `false` to dismiss it. Without an answer, a prompt or confirm is dismissed, and the agent is told what it asked.
- **`browser_expect`** checks the page itself: an element shows a text (or its field holds it), is visible, hidden, there or absent, or the page shows a text. It waits up to 5 s for the page to update after a step. A passing check counts as verifying the change, like a passing test.

**Desktop control.** `codico --allow-desktop` lets the agent use the windows of other applications, through the
system's accessibility interface, which is how screen readers see them:
- `desktop windows` lists the open windows;
- `desktop read` lists the elements of one, each with a path (such as `0/1`), its role, name, value, states and actions;
- `click`, `type` (replaces a field's text), `focus` and `toggle` act on one element, named by its path or its name;
- `desktop open` starts the program under test without waiting for it, and gives its window.

It works by what the controls are and what they are called, not by pixels, so it also works with models that read only
text, and under Wayland. Each step is asked first, because what a window shows goes to the model; `a` allows desktop
actions for the session. Starting a program is always asked: it runs as you, outside the sandbox, until Codico ends. In
Auto mode, the other steps run without asking.

| System | How | What it needs |
| --- | --- | --- |
| Linux | AT-SPI | `python3-gi` and `gir1.2-atspi-2.0` (installed with GNOME and KDE) |
| macOS | System Events | The Accessibility permission for the terminal (System Settings → Privacy & Security) |
| Windows | UI Automation | Nothing more (PowerShell) |

A program shows its controls only if it supports accessibility. GTK, Qt, Windows Forms, WPF and Cocoa apps do. Programs
started from an editor may have it turned off (VS Code sets `NO_AT_BRIDGE=1`); `desktop open` turns it back on for what it
starts. Electron apps need `--force-renderer-accessibility`. `codico doctor` says whether desktop control works here.

**Visual regressions.** With the browser, the agent can save the look of a page and compare later versions with it.
`browser_screenshot` with a `baseline` name saves the whole page (or one element, with `selector`) as
`.codico/visual/<name>.png` the first time, after you approve. Later it compares the page with that baseline: Chromium
compares the pixels, and the agent is told what share of the page differs, in which areas, and around which elements
(`x 0–191, y 128–191, around <button#go> "Create an account"`). An image of the page with the differences in red is kept
in the temporary folder. Once a change is intended, `update` makes the page as it is now the baseline. Commit
`.codico/visual` to share the baselines.
