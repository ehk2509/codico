/**
 * Agents that work for the chat's own agent (the lead): it hands out parts of a task, they work at the same
 * time, and it reads their reports, has their work checked and brings it into the project. One that writes
 * works in a copy of the project of its own (projectCopy.ts), so agents never get in each other's way; one
 * that only reads works in the project itself.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileStat } from '../checkpointGit';
import type { NativeToolDefinition } from '../nativeTools';
import { cleanWorkerName, MAX_PATCH_CHARS, TeamTool } from '../teamTools';
import type { StandaloneAgent, StandaloneEvent } from './agent';
import type { Checkpoints } from './checkpoints';
import { ProjectCopy } from './projectCopy';
import { Conversation, Recorder } from './tui/conversation';
import { toolLabel } from './tui/renderer';

export type AgentRole = 'developer' | 'tester' | 'writer' | 'explorer' | 'reviewer';

export const AGENT_ROLES: Record<AgentRole, { what: string; writes: boolean; brief: string }> = {
    developer: { what: 'writes and checks a part of the work', writes: true, brief: 'You are a developer. Implement the task below completely, then check it: build it, and run or write the tests that show it works. Finish with a short report: what you changed, how you checked it and what came out, and anything left open.' },
    tester: { what: 'writes and runs tests', writes: true, brief: 'You are the tester. Write the tests the task below calls for, run them, and report exactly what passes and what fails, with the failing output. Change the code under test only if the task says so: otherwise report the fault.' },
    writer: { what: 'writes documentation', writes: true, brief: 'You write documentation. Read the code first and describe only what it does. Keep the project\'s tone and format. Finish with a short report of what you wrote and what you were unsure of.' },
    explorer: { what: 'reads and reports, changes nothing', writes: false, brief: 'You explore the project and report. You cannot change files. Answer the task below with what you found, naming files and lines.' },
    reviewer: { what: 'checks others\' work, changes nothing', writes: false, brief: 'You are the reviewer. You cannot change files. Report each problem with its file and line and why it is wrong, the most serious first, then say whether the work can go in as it is.' },
};
export const isAgentRole = (value: string | undefined): value is AgentRole => value !== undefined && value in AGENT_ROLES;

/** `waiting`: for the person's approval. */
export type AgentState = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'stopped';

export interface Agent {
    readonly id: string;
    readonly name: string;
    readonly role: AgentRole;
    readonly task: string;
    model: string;
    state: AgentState;
    /** What it does right now, in a few words. */
    activity: string;
    /** Seconds it has worked, without the stretch it is in; and since when it is in one. */
    seconds: number;
    since?: number;
    steps: number;
    failed: number;
    tokens: { in: number; out: number };
    costUsd: number;
    /** What it said and did. */
    readonly talk: Conversation;
    report?: string;
    /** Why it failed. */
    note?: string;
    changes: FileStat[];
    /** Its work so far is in the project. */
    merged: boolean;
    /** A helper of the delegate tool: it reads and reports within one step of the lead. */
    helper?: boolean;
    copy?: ProjectCopy;
}

export interface TeamHost {
    checkpoints: Checkpoints;
    /** Where the copies are made. */
    folder: string;
    /** How many may work at once. */
    most(): number;
    model(role: AgentRole): string;
    /** The agent's runtime in its folder. */
    runner(agent: Agent, folder: string, onEvent: (event: StandaloneEvent) => void): StandaloneAgent;
    /** May this work come into the project? With a reason for the lead when not. */
    approve(agent: Agent, patch: string): Promise<{ approved: boolean; reason?: string }>;
    /** Throws for a file of the project that must not be written. */
    allowed(file: string): unknown;
    /** What agents did reached the project's files. */
    brought(files: string[]): void;
    /** Something changed that is shown. */
    changed(): void;
    /** For the transcript: an agent has started or ended. */
    say(agent: Agent, what: 'started' | 'ended'): void;
}

const WAIT_SECONDS = 600;
const MAX_WAIT_SECONDS = 1800;
const MAX_REPORT = 6000;
/** Started in one conversation, however few work at once: a lead that goes in circles ends here. */
const MAX_AGENTS = 30;
/** How often an agent's changed files are counted while it works. */
const COUNT_EVERY_MS = 1500;

/** "backend's", "docs'". */
export const whose = (name: string): string => name.endsWith('s') ? `${name}'` : `${name}'s`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
export const agentSeconds = (agent: Agent): number => agent.seconds + (agent.since ? (Date.now() - agent.since) / 1000 : 0);
export const isBusy = (agent: Agent): boolean => agent.state === 'starting' || agent.state === 'working' || agent.state === 'waiting';

/** The team tool as the lead sees it. */
export const TEAM_DEFINITION: NativeToolDefinition = {
    name: 'team',
    description: 'Lead other agents that work at the same time as each other. "start" one (name, role, text = its complete task; worker = another agent whose work it starts from); "wait" until they have finished (workers = names, all by default) and read their reports; '
        + '"changes" shows what one changed; "review" has a reviewer check it (text = what to look at most); "message" sends one a correction or an answer (text); "merge" brings its work into the project.',
    inputSchema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ['start', 'wait', 'changes', 'review', 'message', 'merge'] },
            role: { type: 'string', enum: Object.keys(AGENT_ROLES), description: 'start: ' + Object.entries(AGENT_ROLES).map(([role, { what }]) => `${role} ${what}`).join('; ') },
            name: { type: 'string', description: 'start: a short name after its part of the work (backend, frontend, docs).' },
            text: { type: 'string', description: 'start: the complete task; the agent sees nothing of this conversation. message: what to tell it. review: what to look at most.' },
            worker: { type: 'string', description: 'The agent\'s name. start: the agent whose work the new one starts from.' },
            workers: { type: 'array', items: { type: 'string' }, description: 'wait: the agents waited for; all when absent.' },
            timeout_seconds: { type: 'number', description: 'wait: how long at most (600 by default).' },
        },
        required: ['action'],
        additionalProperties: false,
    },
};

/** What the lead is told about leading. */
export const leadPrompt = (most: number): string => `[Team]
You can lead other agents with the team tool. You plan, hand out parts of the work, check them and bring them together.
Each agent that writes works in a copy of the project of its own, taken as the project is at that moment, at the same time as the others. It sees nothing of this conversation: give it a complete task (the goal, the files and conventions that matter, how to check its work, what to report).
Roles: ${Object.entries(AGENT_ROLES).map(([role, { what }]) => `${role} (${what})`).join(', ')}.
At most ${most} work at once. Split the work so that agents change different files.
1. Read what you need, then say in a few lines which parts there are and who does each.
2. start an agent for each independent part, named after it. A tester can start from a developer's work (worker: its name) once that is done.
3. wait, then read the reports. Look at the changes, or have review check them. Send corrections with message, then wait again.
4. merge the work you accept. If it conflicts with what came in meanwhile, the agent's copy gets the current state: message it to resolve the marked conflicts, wait, and merge again.
5. When everything is in, run the project's build and tests yourself and fix what fails. Report it as done only when they pass.
Make small changes yourself: an agent is for a part of some size.
Without native tool calls, write:
\`\`\`team
action: start
role: developer
name: backend
text:
<the complete task>
\`\`\`
\`\`\`team
action: wait
\`\`\``;

export class Team {
    readonly agents: Agent[] = [];
    private readonly runners = new Map<Agent, StandaloneAgent>();
    private readonly stops = new Map<Agent, AbortController>();
    private readonly recorders = new Map<Agent, Recorder>();
    private readonly counted = new Map<Agent, { at: number; timer?: NodeJS.Timeout }>();
    /** Whoever waits for an agent looks again. */
    private readonly waiting = new Set<() => void>();
    /** The person said something: a wait ends, so that the lead reads it. */
    private nudged = false;
    /** Work comes into the project one agent at a time. */
    private bringing: Promise<unknown> = Promise.resolve();
    private tidied = false;

    constructor(private readonly host: TeamHost) { }

    get busy(): Agent[] { return this.agents.filter(isBusy); }

    find(name: string | undefined): Agent | undefined {
        const wanted = cleanWorkerName(name);
        return this.agents.find(agent => agent.name === wanted) ?? this.agents.find(agent => !!wanted && wanted.length >= 4 && agent.id.startsWith(wanted));
    }

    // ── What the lead does ─────────────────────────────────────────────────────────────────────────────

    /** The lead's call. The answer is text for the model; a call that makes no sense is explained, not thrown. */
    async run(tool: TeamTool, signal: AbortSignal): Promise<string> {
        const tag = `[team ${tool.action}]`;
        try {
            switch (tool.action) {
                case 'start': return `${tag} ${await this.startCall(tool)}`;
                case 'wait': return `${tag} ${await this.waitCall(tool, signal)}`;
                case 'changes': return `${tag} ${await this.changesCall(this.named(tool))}`;
                case 'review': return `${tag} ${await this.reviewCall(this.named(tool), tool.text, signal)}`;
                case 'message': return `${tag} ${this.messageCall(this.named(tool), tool.text)}`;
                case 'merge': return `${tag} ${await this.mergeCall(this.named(tool))}`;
                default: return `${tag} ERROR: use start, wait, changes, review, message or merge.`;
            }
        } catch (error) { return `${tag} ERROR: ${(error as Error).message}`; }
    }

    /** What the lead must know when it is about to finish while agents still work. */
    unfinished(): string | undefined {
        const busy = this.busy.filter(agent => !agent.helper);
        return busy.length ? `[Team] ${busy.map(agent => agent.name).join(', ')} ${busy.length === 1 ? 'is' : 'are'} still working. Wait for ${busy.length === 1 ? 'it' : 'them'} (team, action wait), read the reports and bring the work in, or say why it is not needed.` : undefined;
    }

    nudge(): void { this.nudged = true; this.wake(); }

    private named(tool: TeamTool): Agent {
        const agent = this.find(tool.worker ?? tool.name);
        if (agent) { return agent; }
        throw new Error(`no agent "${tool.worker ?? tool.name ?? ''}". ${this.agents.length ? `The agents: ${this.agents.map(a => a.name).join(', ')}.` : 'None has been started.'}`);
    }

    private async startCall(tool: TeamTool): Promise<string> {
        const task = tool.text?.trim();
        if (!task) { throw new Error('give the agent its task in "text": complete, since it sees nothing of this conversation.'); }
        const role = tool.role ?? (isAgentRole(tool.roleName) ? tool.roleName : 'developer');
        const from = tool.worker ? this.named(tool) : undefined;
        if (from && isBusy(from)) { throw new Error(`${from.name} is still working: wait for it, then start an agent from its work.`); }
        const agent = await this.start(role, tool.name, task, from);
        return `Started ${agent.name} (${role})${from ? ` from ${whose(from.name)} work` : ''}. Start the other independent parts now, if there are any, then wait.`;
    }

    private async waitCall(tool: TeamTool, signal: AbortSignal): Promise<string> {
        const targets = tool.workers?.length ? tool.workers.map(name => this.named({ ...tool, worker: name })) : tool.worker ? [this.named(tool)] : this.agents.filter(agent => !agent.helper && (isBusy(agent) || !agent.merged));
        if (!targets.length) { throw new Error('there is no agent to wait for: start one first.'); }
        const seconds = Math.min(tool.timeoutSeconds ?? WAIT_SECONDS, MAX_WAIT_SECONDS);
        this.nudged = false;
        await this.until(() => !targets.some(isBusy) || this.nudged, seconds, signal);
        const left = targets.filter(isBusy).length;
        const head = this.nudged && left ? 'The user has sent a message, which follows. Read it, then wait again if the work goes on.'
            : left ? `Still working after ${seconds} s: ${left} of ${targets.length}. Wait again, or read what is there.` : 'They have finished.';
        this.nudged = false;
        return [head, ...await Promise.all(targets.map(agent => this.account(agent)))].join('\n\n');
    }

    /** One agent as the lead reads it. */
    private async account(agent: Agent): Promise<string> {
        if (agent.copy) { await this.count(agent); }
        const state = isBusy(agent) ? 'still working' : agent.state === 'done' ? 'finished' : agent.state;
        return [`### ${agent.name} (${agent.role}): ${state}${agent.merged ? ', its work is in the project' : ''}${agent.note ? `: ${agent.note}` : ''}`,
            ...(agent.copy ? [agent.changes.length ? `Changed: ${agent.changes.map(file => `${file.path} +${file.added} -${file.removed}`).join(', ').slice(0, 1500)}` : 'Changed: nothing'] : []),
            ...(agent.report ? [`Report:\n${agent.report.length > MAX_REPORT ? '…' + agent.report.slice(-MAX_REPORT) : agent.report}`] : [])].join('\n');
    }

    private async changesCall(agent: Agent): Promise<string> {
        if (!agent.copy) { return `${agent.name} only reads: it has changed nothing.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file${agent.merged ? ' since its work was brought in' : ''}.`; }
        const cut = patch.length - MAX_PATCH_CHARS;
        return `${agent.name}, ${plural(files.length, 'file')}:\n\`\`\`diff\n${patch.slice(0, MAX_PATCH_CHARS)}\n\`\`\`${cut > 0 ? `\n(cut: ${cut} more characters)` : ''}`;
    }

    private async reviewCall(agent: Agent, focus: string | undefined, signal: AbortSignal): Promise<string> {
        if (!agent.copy) { return `${agent.name} only reads: there is nothing to review.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file: nothing to review.`; }
        const reviewer = await this.start('reviewer', `review-${agent.name}`, `Review the patch below. It was made for this task: "${agent.task.slice(0, 1500)}".\nThe files you can read are the project before this patch. Look for bugs, missed requirements, broken callers and missing tests; read the surrounding code where the patch depends on it.${focus ? `\nLook most at: ${focus}` : ''}\n\n\`\`\`diff\n${patch.slice(0, MAX_PATCH_CHARS)}\n\`\`\`${patch.length > MAX_PATCH_CHARS ? '\n(The patch was cut here.)' : ''}`);
        await this.until(() => !isBusy(reviewer), MAX_WAIT_SECONDS, signal);
        if (reviewer.state !== 'done') { throw new Error(`the review did not finish${reviewer.note ? `: ${reviewer.note}` : ''}. Look at the changes yourself.`); }
        return `Review of ${agent.name}:\n\n${reviewer.report ?? ''}`;
    }

    private messageCall(agent: Agent, text: string | undefined): string {
        if (!text?.trim()) { throw new Error('give the message in "text".'); }
        this.message(agent, `[From the lead]\n${text.trim()}`);
        return `Sent to ${agent.name}. Wait for it to see what it does with it.`;
    }

    private async mergeCall(agent: Agent): Promise<string> {
        if (isBusy(agent)) { throw new Error(`${agent.name} is still working: wait for it first.`); }
        if (!agent.copy) { return `${agent.name} only reads: there is nothing to bring in.`; }
        const { patch, files } = await agent.copy.changes();
        if (!files.length) { return `${agent.name} has not changed any file${agent.merged ? ' since its work was brought in' : ''}: nothing to bring in.`; }
        const answer = await this.host.approve(agent, patch);
        if (!answer.approved) { return `The user declined to bring in ${whose(agent.name)} work.${answer.reason ? ` The user said: ${answer.reason}` : ' Ask what to change, or go on without it.'}`; }
        const result = await this.bringIn(agent);
        if ('conflicts' in result) {
            return `Not brought in: it conflicts with what is in the project now, in ${result.conflicts.join(', ')}. Nothing was changed there. `
                + `${whose(agent.name)} copy now has the current state of the project, with conflict marks in these files: message it to resolve them and check its work again, wait, then merge.`;
        }
        return `Brought in ${whose(agent.name)} work: ${result.files.join(', ') || 'nothing new'}${result.refused.length ? `\nLeft out, because these files are protected here: ${result.refused.join(', ')}` : ''}\nWhen the other parts are in too, run the project's build and tests before you report the task as done.`;
    }

    // ── What the person can do too ─────────────────────────────────────────────────────────────────────

    /** Bring an agent's work into the project. On a conflict nothing is written, and its copy catches up. */
    bringIn(agent: Agent): Promise<{ files: string[]; refused: string[] } | { conflicts: string[] }> {
        const work = this.bringing.then(async () => {
            const result = await agent.copy!.bringIn(file => this.host.allowed(file));
            if ('conflicts' in result) {
                const marked = await agent.copy!.catchUp();
                return { conflicts: [...new Set([...result.conflicts, ...marked])] };
            }
            agent.merged = true;
            agent.changes = [];
            this.host.brought(result.files);
            this.host.changed();
            return result;
        });
        this.bringing = work.catch(() => undefined);
        return work;
    }

    /** Tell an agent something: it reads it at its next step, or starts to work again. */
    message(agent: Agent, text: string): void {
        agent.talk.add({ kind: 'you', text: text.replace(/^\[From the lead\]\n/, '') });
        if (isBusy(agent)) { this.runners.get(agent)!.steer(text); return; }
        void this.work(agent, text);
    }

    stop(agent: Agent): void { this.stops.get(agent)?.abort(); }
    stopAll(): void { for (const agent of this.busy) { this.stop(agent); } }

    /** End the team: what was not brought in is kept as a patch file. Gives what there is to say about it. */
    async close(): Promise<{ agent: Agent; patch: string }[]> {
        this.stopAll();
        await this.until(() => !this.busy.length, 10);
        const kept: { agent: Agent; patch: string }[] = [];
        await Promise.all(this.agents.map(async agent => {
            clearTimeout(this.counted.get(agent)?.timer);
            if (!agent.copy) { return; }
            const patch = await this.keep(agent.copy, agent.name).catch(() => undefined);
            if (patch) { kept.push({ agent, patch }); }
            await agent.copy.remove().catch(() => undefined);
            fs.rmSync(agent.copy.folder + '.json', { force: true });
        }));
        this.agents.length = 0;
        for (const map of [this.runners, this.stops, this.recorders, this.counted]) { map.clear(); }
        this.host.changed();
        return kept;
    }

    private async keep(copy: ProjectCopy, name: string): Promise<string | undefined> {
        const { patch, files } = await copy.changes();
        if (!files.length) { return undefined; }
        const file = path.join(this.host.folder, `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${name}.patch`);
        fs.writeFileSync(file, patch, { mode: 0o600 });
        return file;
    }

    // ── One agent ──────────────────────────────────────────────────────────────────────────────────────

    async start(role: AgentRole, wanted: string | undefined, task: string, from?: Agent): Promise<Agent> {
        const most = this.host.most();
        const working = this.busy.filter(agent => !agent.helper).length;
        if (working >= most) { throw new Error(`${working} agents are working, the most allowed at once. Wait for one to finish first.`); }
        if (this.agents.filter(agent => !agent.helper).length >= MAX_AGENTS) { throw new Error(`${MAX_AGENTS} agents have been started in this conversation, which is the most.`); }
        const agent = this.add(role, wanted, task);
        const { name } = agent;
        let folder = this.host.checkpoints.cwd;
        if (AGENT_ROLES[role].writes) {
            await this.tidy();
            const copy = await ProjectCopy.create(this.host.checkpoints, path.join(this.host.folder, `${name}-${agent.id}`), from?.copy);
            if ('error' in copy) { this.agents.splice(this.agents.indexOf(agent), 1); this.host.changed(); throw new Error(copy.error); }
            agent.copy = copy;
            folder = copy.folder;
            // Whose copy it is, should this program end without tidying up.
            fs.writeFileSync(folder + '.json', JSON.stringify({ pid: process.pid, cwd: this.host.checkpoints.cwd, store: this.host.checkpoints.store, name }), { mode: 0o600 });
        }
        this.runners.set(agent, this.host.runner(agent, folder, event => this.event(agent, event)));
        this.host.say(agent, 'started');
        agent.talk.add({ kind: 'you', text: task });
        const place = agent.copy ? 'You work in a copy of the project of your own, as it was when you started: change files freely, they are checked before they go into the project. Installed packages are linked from the project, so do not install, update or remove any; if one is missing, say so in your report. '
            + 'Files that hold secrets, such as .env, are not in the copy. git shows your own changes; there is no history and nowhere to push. ' : '';
        void this.work(agent, `[Agent: ${role}] ${AGENT_ROLES[role].brief}\nYou are "${name}", one of several agents that work for a lead at the same time, on other parts. ${place}Use no fixed ports. Keep to the task.\n\n${task}`);
        return agent;
    }

    private add(role: AgentRole, wanted: string | undefined, task: string): Agent {
        const base = cleanWorkerName(wanted) ?? role;
        let name = base;
        for (let n = 2; this.agents.some(agent => agent.name === name); n++) { name = `${base}-${n}`; }
        const agent: Agent = { id: randomBytes(4).toString('hex'), name, role, task, model: this.host.model(role), state: 'starting', activity: 'getting ready', seconds: 0, since: Date.now(),
            steps: 0, failed: 0, tokens: { in: 0, out: 0 }, costUsd: 0, talk: new Conversation(), changes: [], merged: false };
        this.agents.push(agent);
        this.recorders.set(agent, new Recorder(agent.talk));
        this.host.changed();
        return agent;
    }

    /** A read-only helper of the delegate tool, shown like the others while the lead waits for it. */
    helper(task: string): { model: string; event(event: StandaloneEvent): void; end(report: string | undefined, error?: string): void } {
        const old = this.agents.filter(agent => agent.helper && !isBusy(agent));
        if (old.length > 7) { this.agents.splice(this.agents.indexOf(old[0]), 1); }
        const agent = Object.assign(this.add('explorer', 'helper', task), { helper: true, state: 'working' as const, activity: 'thinking' });
        agent.talk.add({ kind: 'you', text: task });
        return {
            model: agent.model,
            event: event => this.event(agent, event),
            end: (report, error) => {
                this.recorders.get(agent)?.close();
                Object.assign(agent, { state: error === undefined ? 'done' : 'failed', report, note: error, seconds: agentSeconds(agent), since: undefined, activity: '' });
                this.host.changed();
            },
        };
    }

    private async work(agent: Agent, text: string): Promise<void> {
        const stop = new AbortController();
        this.stops.set(agent, stop);
        Object.assign(agent, { state: 'working', activity: 'thinking', since: Date.now(), note: undefined });
        this.host.changed();
        const runner = this.runners.get(agent)!;
        try {
            let next: string | undefined = text;
            // Messages that came too late for one turn are the next one.
            while (next !== undefined) {
                agent.report = await runner.run(next, stop.signal);
                next = runner.takePendingSteers().join('\n\n') || undefined;
            }
            agent.state = 'done';
        } catch (error) {
            const message = (error as Error).message.replace(/\s+/g, ' ');
            // Its budget used up: stopped, not failed; a message from the lead gives it another.
            const budget = /^Stopped: this request has (used \S+ tokens|cost \S+), its budget is (\S+)\./.exec(message);
            agent.state = stop.signal.aborted || budget ? 'stopped' : 'failed';
            agent.note = budget ? `it has ${budget[1]}, its budget is ${budget[2]} (a message gives it another)` : stop.signal.aborted ? undefined : message.slice(0, 300);
        }
        this.recorders.get(agent)?.close();
        if (agent.copy) { await this.count(agent); }
        if (agent.changes.length) { agent.merged = false; }
        agent.seconds = agentSeconds(agent);
        agent.since = undefined;
        agent.activity = '';
        this.host.say(agent, 'ended');
        this.host.changed();
        this.wake();
    }

    private event(agent: Agent, e: StandaloneEvent): void {
        this.recorders.get(agent)?.take(e);
        if (e.type === 'toolStart') { agent.steps++; agent.activity = `${toolLabel(e.tool ?? 'tool')} ${(e.text ?? '').replace(/\s+/g, ' ').trim()}`.trim(); }
        else if (e.type === 'toolResult') {
            agent.activity = 'thinking';
            if (e.ok === false) { agent.failed++; }
            if (agent.copy && ['write_file', 'edit_file', 'run_terminal'].includes(e.tool ?? '')) { this.countSoon(agent); }
        } else if (e.type === 'delta') { agent.activity = 'writing'; }
        else if (e.type === 'usage') {
            agent.tokens.in += e.promptTokens ?? 0;
            agent.tokens.out += e.completionTokens ?? 0;
            agent.costUsd += e.costUsd ?? 0;
        }
        this.host.changed();
    }

    /** The agent waits for the person's answer while `ask` runs. */
    async asking<T>(agent: Agent, ask: () => Promise<T>): Promise<T> {
        const { activity } = agent;
        Object.assign(agent, { state: 'waiting', activity: 'needs your approval' });
        this.host.changed();
        try { return await ask(); }
        finally { if (agent.state === 'waiting') { Object.assign(agent, { state: 'working', activity }); } this.host.changed(); }
    }

    private countSoon(agent: Agent): void {
        const counted = this.counted.get(agent) ?? { at: 0 };
        this.counted.set(agent, counted);
        if (counted.timer) { return; }
        counted.timer = setTimeout(() => { counted.timer = undefined; counted.at = Date.now(); void this.count(agent); }, Math.max(0, counted.at + COUNT_EVERY_MS - Date.now()));
        counted.timer.unref?.();
    }
    private async count(agent: Agent): Promise<void> {
        const changes = await agent.copy?.changes().catch(() => undefined);
        if (changes) { agent.changes = changes.files; this.host.changed(); }
    }

    private wake(): void { for (const look of [...this.waiting]) { look(); } }
    /** Until something is so, the time is up or the signal comes. */
    private until(so: () => boolean, seconds: number, signal?: AbortSignal): Promise<void> {
        return new Promise(resolve => {
            const look = (): void => { if (so() || signal?.aborted) { done(); } };
            const done = (): void => { clearTimeout(timer); this.waiting.delete(look); signal?.removeEventListener('abort', look); resolve(); };
            const timer = setTimeout(done, seconds * 1000);
            this.waiting.add(look);
            signal?.addEventListener('abort', look);
            look();
        });
    }

    /** Copies left by a Codico that ended without tidying up: their work is kept as a patch, the copies go. */
    private async tidy(): Promise<void> {
        if (this.tidied) { return; }
        this.tidied = true;
        let names: string[] = [];
        try { names = fs.readdirSync(this.host.folder).filter(name => name.endsWith('.json')); } catch { /* none yet */ }
        for (const name of names) {
            const file = path.join(this.host.folder, name);
            try {
                const left = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number; cwd: string; store: string; name: string };
                if (alive(left.pid)) { continue; }
                const copy = await ProjectCopy.reopen(file.slice(0, -5), left);
                if (copy) { await this.keep(copy, left.name).catch(() => undefined); await copy.remove(); }
                fs.rmSync(file, { force: true });
            } catch { /* not one of ours, or in use: the next time */ }
        }
    }
}

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
