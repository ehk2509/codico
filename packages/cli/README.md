# Codico: a coding agent for your terminal, with the model you choose

[![npm version](https://img.shields.io/npm/v/codico_cli)](https://www.npmjs.com/package/codico_cli)
[![MIT license](https://img.shields.io/npm/l/codico_cli)](https://github.com/ehk2509/codico/blob/main/LICENSE)
[![Node.js 20+](https://img.shields.io/node/v/codico_cli)](https://nodejs.org)

Say what you want in plain words. Codico reads your project, edits files, runs your tests, and shows you each change before it makes it. Use a free local model, your own API key, or the Claude Code or Codex login you already have.

```sh
npm install -g codico_cli
codico
```

Just trying it? `npx codico_cli` runs it without installing. It needs Node.js 20 or later, on Windows, macOS or Linux. No editor and no Codico account.

```
agent ❯ the date parser fails on leap years, fix it and run the tests
● Read(src/date.ts)
  ⎿  Read 40 lines
● Edit(src/date.ts)          you see the diff: Enter approves, Tab says what to do instead
● Bash(npm test)
✓ Done · 3 tools · +4 −1 · /undo puts it back
```

## Why Codico

- **Any model.** Switch with `/model`, even in the middle of a conversation. One model can plan and another carry the plan out.
- **It can stay on your computer.** With Ollama or another local server, your code goes to no cloud model and costs nothing per request. Codico collects no telemetry.
- **You decide what happens.** By default, every edit and command waits for one key. You can edit a change before it is written, or say why not and Codico tries again.
- **Mistakes are cheap.** `/undo` puts the files back. `/rewind` takes the files and the conversation back to any earlier request.
- **Made for scripts too.** Pipe text in, get JSON out, run jobs in the background or on a schedule.
- **Open source**, under the MIT license.

## Pick a model

| You have | Do this |
| --- | --- |
| Nothing yet, and want it free and local | Install [Ollama](https://ollama.com), then `ollama pull qwen3:14b` and `codico --model ollama/qwen3:14b` |
| An API key (Anthropic, OpenAI, Google, Groq, DeepSeek, Mistral, xAI, Cerebras, OpenRouter) | `codico auth`, then choose a model with `/model` |
| Claude Code or Codex, signed in | `codico`, then choose it with `/model` |
| LM Studio, llama.cpp, vLLM or another OpenAI-compatible server | `codico --model ollama/<name> --ollama-url <url>` |

Keep your choice with `codico config set model ollama/qwen3:14b`. If something is missing, `codico doctor` says what and how to fix it.

## Things to try

```sh
codico agent "Explain how this project is organised" --ask
git diff | codico "review this"
codico agent "Fix the failing tests" --worktree --allow-edits --allow-commands
codico agent "Summarise src/" --json
codico schedule add "0 9 * * 1-5" "Summarise yesterday's commits"
```

In a conversation:

| Type | To |
| --- | --- |
| `@src/app.ts` or `@shot.png` | attach a file or an image |
| `!npm test` | run a command yourself and share its output |
| Shift+Tab | change mode |
| `/diff` | see what changed |
| `/undo`, `/rewind` | go back |
| `/` or `?` | see every command or shortcut |

## Four modes

| Mode | What Codico may do |
| --- | --- |
| **Ask** | Read and answer. It cannot change files or run commands. |
| **Plan** | Write a plan for you to approve. It cannot change files or run commands. |
| **Agent** | Edit files and run commands, asking before each one. |
| **Auto** | The same without asking. |

`/permissions` chooses kinds of action that no longer ask, such as read-only commands. Approved commands run with your account's rights and are not sandboxed, so use Auto and `--yes` only in folders and environments you trust.

## Make it yours

- **Project instructions:** `AGENTS.md`, and rules in `.codico/rules/` that can apply to some files only.
- **MCP servers,** local or over HTTP, with sign-in: `codico mcp add`, then `/mcp`.
- **Skills and agents:** `codico skill add owner/repo`, or your own in `.codico/skills` and `.codico/agents`.
- **Web and browser tools,** off until you turn them on with `--allow-web` and `--allow-browser` (needs Chromium or Chrome).
- **Hooks, notifications, saved conversations** and more are in the [full guide](https://github.com/ehk2509/codico/blob/main/STANDALONE-CLI.md).

## Use it from Node.js

```js
const { createCodicoAgent } = require('codico_cli');

const agent = createCodicoAgent({ cwd: process.cwd(), model: 'ollama/qwen3:14b' });
console.log(await agent.run('Review the current project'));
```

(In a CommonJS file, put the `await` inside an async function.) `agent.runStream(prompt)` gives the reply and the tool calls as they happen, and an `AbortSignal` stops a request. TypeScript types are included.

## Links

[Guide](https://github.com/ehk2509/codico/blob/main/STANDALONE-CLI.md) · [Changelog](https://github.com/ehk2509/codico/blob/main/CHANGELOG.md) · [Report a problem](https://github.com/ehk2509/codico/issues) · [VS Code extension and source](https://github.com/ehk2509/codico)

If Codico helps you, a star on [GitHub](https://github.com/ehk2509/codico) helps others find it.
