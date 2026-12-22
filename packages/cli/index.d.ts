export type AgentRole = 'system' | 'user' | 'assistant' | 'tool';
export type CliPermission = 'read' | 'edits' | 'all';
export type ChatMessage = { role: AgentRole; content: string | Array<{type: string; text?: string; image_url?: {url:string}}>; [key: string]: unknown };
export interface CheckReport {
  status: 'passed' | 'failed' | 'unverified';
  files: string[];
  checks: Array<{ kind: 'test' | 'typecheck' | 'lint' | 'build'; outcome: 'passed' | 'failed' | 'unknown'; detail: string }>;
  note: string;
}
/**
 * `delta` streams visible model text as it arrives; `text` is the complete visible text of one model reply.
 * `toolOutput` is a piece of what a running command prints; its `toolResult` has all of it.
 * `model`: another model (`text`) goes on with the request, because the one before (`argument`) failed for the reason in `tool`.
 */
export interface StandaloneEvent { type: 'text' | 'delta' | 'toolStart' | 'toolOutput' | 'toolResult' | 'usage' | 'thinking' | 'compacted' | 'verification' | 'steered' | 'rule' | 'model' | 'review'; items?: Array<{status: 'active' | 'pending' | 'done' | 'failed'; text: string}>; callId?: string; argument?: string; report?: CheckReport; text?: string; tool?: string; ok?: boolean; promptTokens?: number; completionTokens?: number; /** toolResult of a write or edit: the errors and warnings the language server sees in the file afterwards. */ problems?: { errors: number; warnings: number }; /** review: what the reviewer (`argument`) found, one line each; `final`: no fix follows. */ findings?: string[]; final?: boolean }
/** What is asked: a file and its complete proposed content, or a command. */
export interface ReviewRequest { filepath?: string; proposed?: string; command?: string }
/** `reason` goes to the model with a refusal; `content` replaces the proposed file content or command. */
export interface ReviewAnswer { approved: boolean; reason?: string; content?: string; /** A person answered it: with sandbox 'unattended', the command then runs outside the sandbox. */ asked?: boolean }
export type CliReview = (kind: 'write' | 'command', description: string, request: ReviewRequest) => Promise<ReviewAnswer>;
export interface StandaloneConfig {
  cwd: string;
  model: string;
  permissions?: CliPermission;
  approve?: (kind: 'write' | 'command', description: string) => Promise<boolean>;
  /** Like `approve`, but the answer can carry a reason, or your own version of the change or command. */
  review?: CliReview;
  maxSteps?: number;
  /** How hard models that reason think (default medium). */
  effort?: 'low' | 'medium' | 'high';
  /** Seconds a command may run before it is stopped (default 120). */
  commandTimeoutSeconds?: number;
  /**
   * true: someone can answer, so the model may end a reply with a question (a <clarify> block with options).
   * false: nobody can, and the model is told to decide for itself.
   */
  canAsk?: boolean;
  /** Text added to the system prompt. */
  extraInstructions?: string;
  /** 'off': never summarise the conversation to fit the model's window (default 'auto'). */
  compaction?: 'auto' | 'off';
  contextWindow?: number;
  ollamaUrl?: string;
  onEvent?: (event: StandaloneEvent) => void;
  project?: ProjectContext;
  mcp?: StdioMcp;
  browser?: CliBrowser;
  web?: CliWeb;
  allowDelegation?: boolean;
  /** The model that summarises the conversation when it grows too long (default: `model`). */
  summaryModel?: string;
  /**
   * The model failed in a way another model would not (`reason`: rate-limited, unreachable, out of credit…).
   * Return the model to go on with for the rest of this request (the same one tries again), or undefined to fail.
   */
  onModelFailure?: (model: string, reason: string, error: string) => Promise<string | undefined>;
  /** Commands in the operating system's sandbox: 'unattended' (those `approve` or `review` let through without `asked: true`), 'always', 'off'. */
  sandbox?: { setting: 'unattended' | 'always' | 'off'; network: boolean; writable?: string[] };
  /** The most one request may use; it stops with an error past it. */
  budget?: { tokens?: number; costUsd?: number };
  /** The project's language servers: the agent's lsp tool, and the errors each of its edits brings. */
  languageServers?: LanguageServers;
  /** Dev servers started with the app tool, shared among agents (default: each agent its own). */
  apps?: AppRunner;
  /** Other applications' windows, read and used through the accessibility interface: the desktop tool (CliDesktop). */
  desktop?: { run(tool: { type: 'desktop'; action: 'windows' | 'read' | 'click' | 'type' | 'focus' | 'toggle' | 'open'; window?: string; element?: string; text?: string; command?: string }, signal: AbortSignal): Promise<string> };
  /**
   * After a request that changed code, a reviewer (`model`, default the agent's) reads the whole change; the
   * problems it finds go back to the agent `rounds` times (default 1), and a last review says what is left.
   */
  autoReview?: { model?: string; rounds?: number };
}
export declare class StandaloneAgent {
  constructor(config: StandaloneConfig);
  readonly history: ChatMessage[];
  lastVerification?: CheckReport;
  readonly workspace: NodeWorkspace;
  /** The model that answers now: another one while it stands in after a failure (onModelFailure). */
  readonly model: string;
  /** The review of each request's change from now on (see StandaloneConfig.autoReview). */
  autoReview: { model?: string; rounds?: number } | undefined;
  contextWindow(): Promise<number | undefined>;
  compact(signal?: AbortSignal): Promise<boolean>;
  run(prompt: string, signal?: AbortSignal): Promise<string>;
  runStream(prompt: string, signal?: AbortSignal): AsyncIterable<StandaloneEvent>;
}
export declare function createCodicoAgent(config: StandaloneConfig): StandaloneAgent;
/**
 * Desktop control: other applications' windows through AT-SPI (Linux), System Events (macOS) or UI
 * Automation (Windows). `approve` is asked before each step; starting a program asks with `always`.
 */
export declare class CliDesktop {
  constructor(approve: (kind: 'write' | 'command', description: string, always?: boolean) => Promise<boolean>, platform?: NodeJS.Platform);
  run(tool: { type: 'desktop'; action: 'windows' | 'read' | 'click' | 'type' | 'focus' | 'toggle' | 'open'; window?: string; element?: string; text?: string; command?: string }, signal: AbortSignal): Promise<string>;
  /** Ends the programs it started. */
  stopAll(): void;
}
export interface LanguageServerSpec { id: string; name: string; extensions: string[]; command: string; args: string[] }
/** Starts a server program in the project folder, with its input and output as pipes. */
export type LanguageServerLaunch = (program: string, args: string[], cwd: string) => import('node:child_process').ChildProcess;
export declare const plainLaunch: LanguageServerLaunch;
/** Through the operating system's sandbox: `wrap` is commandBox(...).wrap. */
export declare function confinedLaunch(wrap: (shell: string, command: string) => { file: string; args: string[] }): LanguageServerLaunch;
export interface LanguageServerProgram { name: string; commands: string[]; command?: string; program?: string; used: boolean; install: string }
/** Each language: its servers, the one installed (on PATH, outside the project) and whether the project uses it. */
export declare function serverPrograms(root: string, env?: Record<string, string | undefined>): LanguageServerProgram[];
/**
 * The language servers of a project (TypeScript, Python, Go, Rust, C and C++), started when a file of their
 * language is worked on. `permit` is asked once for each language: how the server starts, or why it does not.
 */
export declare class LanguageServers {
  constructor(root: string, permit: (spec: LanguageServerSpec, program: string) => Promise<LanguageServerLaunch | string>, env?: Record<string, string | undefined>);
  readonly root: string;
  /** The languages with a server installed. */
  languages(): string[];
  status(): Array<LanguageServerProgram & { state: 'idle' | 'starting' | 'running' | 'stopped' | 'unavailable'; why?: string }>;
  stopAll(): Promise<void>;
  /** Ends every server at once; resolves when they have ended (at most 3 s). */
  killAll(): Promise<void>;
}
export declare class NodeWorkspace {
  constructor(cwd:string, permissions?:CliPermission, approve?:(kind:'write'|'command',description:string)=>Promise<boolean>);
  readonly cwd: string;
  resolve(filepath:string):string;
}
export interface SavedSession {
  version: 1; id:string; workspace:string; model:string; updatedAt:string; history:ChatMessage[];
}
export declare class SessionStore {
  constructor(workspace:string,baseDir?:string);
  readonly root:string; readonly workspace:string;
  create(model:string):SavedSession;
  save(session:SavedSession):void;
  load(id:string):SavedSession;
  list():Array<{id:string;model:string;updatedAt:string}>;
  latest():SavedSession|undefined;
  remove(id:string):void;
}
export declare class ProjectContext { constructor(workspace:string); readonly preamble:string; expand(request:string):string; }
export declare class StdioMcp { constructor(workspace:string,approve:(kind:'write'|'command',description:string)=>Promise<boolean>); readonly tools:Array<{server:string;name:string;description:string}>; connect(configs:Array<{name:string;command:string;args:string[];env:Record<string,string>}>):Promise<string[]>; close():Promise<void>; }
export declare class CliBrowser {
  constructor(approve:(kind:'write'|'command',description:string)=>Promise<boolean>, executablePath?:string, allowPrivateNetwork?:boolean, folder?:string);
  /** The browser may open this local origin (an app Codico started). */
  allowOrigin(origin:string):void;
  close():Promise<void>;
}
/** Dev servers started with the app tool: running until stopped; pass one as `apps` to share it among agents. */
export declare class AppRunner {
  readonly origins: string[];
  logs(origin?: string): string;
  stop(origin?: string): number;
}
export declare function loadMcpConfig(workspace:string, explicit?:string):Array<{name:string;command:string;args:string[];env:Record<string,string>}>;
export declare function parseCliArgs(args:string[]):Record<string,unknown>;
export declare function main(args:string[]):Promise<number>;
export declare const HELP:string;
export declare const CLI_SYSTEM_PROMPT:string;
export declare class CliWeb { constructor(approve:(kind:'write'|'command',description:string)=>Promise<boolean>); }

export interface Paint { enabled: boolean; [style: string]: unknown }
export declare function painter(enabled: boolean): Paint;
export declare function detectColor(stream?: { isTTY?: boolean }, env?: Record<string, string | undefined>): boolean;
export declare function stripAnsi(text: string): string;
export declare function sanitize(text: string): string;
/** Renders StandaloneEvents as Codico's terminal transcript (spinner, tool lines, streamed markdown). */
export declare class TranscriptRenderer {
  constructor(out: { write(text: string): unknown; isTTY?: boolean; columns?: number }, err: { write(text: string): unknown; isTTY?: boolean; columns?: number }, paint: Paint, toolNames: ReadonlySet<string>, verbose?: boolean);
  verbose: boolean;
  readonly totals: { promptTokens: number; completionTokens: number; turns: number };
  beginTurn(): void;
  handle(event: StandaloneEvent): void;
  endTurn(outcome: 'done' | 'stopped' | 'failed', message?: string): void;
}
export declare class MarkdownStream {
  constructor(paint: Paint, width: () => number, write: (text: string) => void, toolNames?: ReadonlySet<string>);
  readonly wrote: boolean;
  push(delta: string): void;
  end(): void;
}
export declare function colorDiff(text: string, paint: Paint, maxLines?: number): string;
export declare function toolLabel(tool: string): string;
export declare function summarizeResult(tool: string, text: string, ok: boolean): { summary: string; preview: string[] };
export declare function attachMentions(prompt: string, workspace: NodeWorkspace, signal: AbortSignal): Promise<{ prompt: string; attached: string[]; failed: string[] }>;
export interface UserConfig {
  model?: string; planModel?: string; ollamaUrl?: string; maxSteps?: number; commandTimeout?: number;
  effort?: 'low' | 'medium' | 'high'; verbose?: boolean; notify?: boolean; links?: 'vscode' | 'file' | 'off';
  theme?: string; accent?: string; favoriteModels?: string[];
  layout?: 'compact' | 'standard' | 'advanced' | 'auto'; mouse?: boolean; maxAgents?: number; team?: 'ask' | 'auto';
  explorerModel?: string; developerModel?: string; testerModel?: string; reviewerModel?: string; writerModel?: string; summaryModel?: string;
  fallbackModels?: string[]; fallback?: 'ask' | 'auto' | 'off';
  sandbox?: 'unattended' | 'always' | 'off'; sandboxNetwork?: boolean; sandboxWritable?: string[];
  tokenBudget?: number; agentTokenBudget?: number; costBudget?: number;
  languageServers?: 'ask' | 'auto' | 'off'; autoReview?: 'on' | 'off';
}
export declare function loadUserConfig(file?: string): { config: UserConfig; warning?: string };
export declare function setUserConfig(key: string, value: string | undefined, file?: string): UserConfig;
export declare function runDoctor(model: string, ollamaUrl: string, cwd: string): Promise<Array<{ name: string; status: 'ok' | 'warn' | 'fail'; detail: string }>>;
