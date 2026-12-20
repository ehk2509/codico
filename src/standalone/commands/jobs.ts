/**
 * Background jobs and schedules.
 *   codico agent "<task>" --background [options]   start the task as a background job and return at once
 *   codico jobs [list]                              the jobs, running or finished
 *   codico jobs show <id>                           what a job did and answered
 *   codico jobs stop <id>
 *   codico schedule add "<cron>" "<task>" [options] run a task on a schedule (minute hour day month weekday)
 *   codico schedule list | remove <id> | run
 * `codico schedule run` is the scheduler: keep it running (a terminal, or started at login); it starts each
 * scheduled task as a background job when it is due. A job runs without a person: it may change files or
 * run commands only with the permission options given (--auto, --allow-edits…).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { codicoHome } from '../projectContext';
import { CommandContext, timeAgo } from './context';

export interface Job { id: string; task: string; cwd: string; pid: number; started: string; args: string[]; schedule?: string }
export interface Schedule { id: string; cron: string; task: string; cwd: string; args: string[]; created: string; lastRun?: string }

const jobsDir = (): string => path.join(codicoHome(), 'jobs');
const schedulesFile = (): string => path.join(codicoHome(), 'schedules.json');

/**
 * Start a codico command line (`agent <task> [options]`) detached with --json, logging to
 * ~/.codico/jobs/<id>.log. Piped input, if any, is handed to the job as its standard input.
 */
export function startJob(task: string, cwd: string, args: string[], entry = process.argv[1], schedule?: string, input?: string): Job {
    const dir = jobsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = randomUUID().slice(0, 8);
    const log = fs.openSync(path.join(dir, `${id}.log`), 'a', 0o600);
    let stdinFd: number | 'ignore' = 'ignore';
    if (input) {
        const inputFile = path.join(dir, `${id}.input`);
        fs.writeFileSync(inputFile, input, { mode: 0o600 });
        stdinFd = fs.openSync(inputFile, 'r');
    }
    const child = spawn(process.execPath, [entry, ...args, '--json', '--cwd', cwd], {
        cwd, detached: true, stdio: [stdinFd, log, log], windowsHide: true, env: { ...process.env, CODICO_JOB_ID: id },
    });
    child.unref();
    fs.closeSync(log);
    if (typeof stdinFd === 'number') { fs.closeSync(stdinFd); }
    const job: Job = { id, task, cwd, pid: child.pid ?? 0, started: new Date().toISOString(), args, ...(schedule ? { schedule } : {}) };
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(job, null, 2) + '\n', { mode: 0o600 });
    return job;
}

function alive(pid: number): boolean {
    if (!pid) { return false; }
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

interface JobState { job: Job; status: 'running' | 'done' | 'failed' | 'ended'; answer: string; result?: Record<string, unknown> }

function jobState(job: Job): JobState {
    let text = '';
    try { text = fs.readFileSync(path.join(jobsDir(), `${job.id}.log`), 'utf8'); } catch { /* no output yet */ }
    const events = text.split('\n').map(line => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } }).filter(Boolean) as Record<string, unknown>[];
    const result = events.find(e => e.type === 'run_result');
    const answers = events.filter(e => e.type === 'text').map(e => String(e.text ?? ''));
    const error = events.find(e => e.type === 'error');
    const status = result ? (result.ok ? 'done' : 'failed') : error ? 'failed' : alive(job.pid) ? 'running' : 'ended';
    return { job, status, answer: answers.join('\n\n') || String(error?.message ?? ''), result };
}

function listJobs(): Job[] {
    try {
        return fs.readdirSync(jobsDir()).filter(n => n.endsWith('.json'))
            .map(n => { try { return JSON.parse(fs.readFileSync(path.join(jobsDir(), n), 'utf8')) as Job; } catch { return undefined; } })
            .filter((j): j is Job => !!j).sort((a, b) => b.started.localeCompare(a.started));
    } catch { return []; }
}

export async function jobsCommand(args: string[], ctx: CommandContext): Promise<number> {
    const { p, out } = ctx;
    const [action = 'list', id] = args;
    const find = (): Job => {
        const job = listJobs().find(j => j.id.startsWith(id ?? '\u0000'));
        if (!job) { throw new Error(`No job ${id ?? ''} (see codico jobs)`); }
        return job;
    };
    if (action === 'list') {
        const states = listJobs().slice(0, 30).map(jobState);
        if (ctx.json) { out.write(JSON.stringify(states.map(s => ({ ...s.job, status: s.status })), null, 2) + '\n'); return 0; }
        if (!states.length) { out.write(p.gray('No background jobs. Start one with: codico agent "<task>" --background --auto') + '\n'); return 0; }
        const color = { running: p.accent, done: p.green, failed: p.red, ended: p.yellow };
        for (const s of states) {
            out.write(`${p.bold(s.job.id)}  ${color[s.status](s.status.padEnd(7))}  ${p.gray(timeAgo(s.job.started).padEnd(11))} ${s.job.task.replace(/\s+/g, ' ').slice(0, 70)}${s.job.schedule ? p.gray(`  (schedule ${s.job.schedule})`) : ''}\n`);
        }
        return 0;
    }
    if (action === 'show') {
        const state = jobState(find());
        if (ctx.json) { out.write(JSON.stringify({ ...state.job, status: state.status, answer: state.answer, result: state.result }, null, 2) + '\n'); return 0; }
        out.write(`${p.bold(state.job.task)}\n${p.gray(`${state.status} · started ${timeAgo(state.job.started)} · ${state.job.cwd}`)}\n\n${state.answer || p.gray('(no answer yet)')}\n`);
        return 0;
    }
    if (action === 'stop') {
        const job = find();
        if (!alive(job.pid)) { out.write(p.gray(`Job ${job.id} is not running.`) + '\n'); return 0; }
        if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }); } else { process.kill(-job.pid); }
        out.write(`${p.green('✓')} Stopped ${job.id}\n`);
        return 0;
    }
    throw new Error(`Unknown jobs action "${action}" (list, show, stop)`);
}

// ── Schedules ───────────────────────────────────────────────────────────────────────────────────────────

const FIELDS: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** The values a cron field allows (`*`, lists, ranges and steps), or an error. */
function fieldValues(field: string, [min, max]: [number, number]): Set<number> {
    const values = new Set<number>();
    for (const part of field.split(',')) {
        const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
        if (!match) { throw new Error(`"${part}" is not a cron field value`); }
        const from = match[1] === '*' ? min : Number(match[2]);
        const to = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] ? max : from;
        const step = match[4] ? Number(match[4]) : 1;
        if (from < min || to > max || from > to || step < 1) { throw new Error(`"${part}" is out of range ${min}-${max}`); }
        for (let v = from; v <= to; v += step) { values.add(v); }
    }
    return values;
}

/** Whether a five-field cron expression (minute hour day month weekday) matches a moment. */
export function cronMatches(expression: string, at: Date): boolean {
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 5) { throw new Error('A schedule has five fields: minute hour day-of-month month day-of-week'); }
    const [minutes, hours, days, months, weekdays] = fields.map((f, i) => fieldValues(f, FIELDS[i]));
    if (weekdays.has(7)) { weekdays.add(0); }
    const dayRestricted = fields[2] !== '*';
    const weekdayRestricted = fields[4] !== '*';
    const dayOk = days.has(at.getDate());
    const weekdayOk = weekdays.has(at.getDay());
    // Standard cron: when both day fields are restricted, either one matching is enough.
    const dateOk = dayRestricted && weekdayRestricted ? dayOk || weekdayOk : dayOk && weekdayOk;
    return minutes.has(at.getMinutes()) && hours.has(at.getHours()) && months.has(at.getMonth() + 1) && dateOk;
}

function loadSchedules(): Schedule[] {
    try { return JSON.parse(fs.readFileSync(schedulesFile(), 'utf8')) as Schedule[]; } catch { return []; }
}
function saveSchedules(schedules: Schedule[]): void {
    fs.mkdirSync(path.dirname(schedulesFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(schedulesFile(), JSON.stringify(schedules, null, 2) + '\n', { mode: 0o600 });
}

export async function scheduleCommand(args: string[], ctx: CommandContext, stop?: AbortSignal): Promise<number> {
    const { p, out } = ctx;
    const [action = 'list', ...rest] = args;
    if (action === 'list') {
        const schedules = loadSchedules();
        if (ctx.json) { out.write(JSON.stringify(schedules, null, 2) + '\n'); return 0; }
        if (!schedules.length) { out.write(p.gray('No schedules. Add one with: codico schedule add "0 9 * * 1-5" "Review yesterday\'s commits" --allow-commands --yes') + '\n'); return 0; }
        for (const s of schedules) {
            out.write(`${p.bold(s.id)}  ${p.cyan(s.cron.padEnd(16))} ${s.task.replace(/\s+/g, ' ').slice(0, 60)}  ${p.gray(`${s.cwd}${s.lastRun ? ' · last ' + timeAgo(s.lastRun) : ''}`)}\n`);
        }
        out.write(p.gray('\nTasks run while the scheduler is running: codico schedule run') + '\n');
        return 0;
    }
    if (action === 'add') {
        const [cron, task, ...options] = rest;
        if (!cron || !task) { throw new Error('codico schedule add "<minute hour day month weekday>" "<task>" [options]'); }
        cronMatches(cron, new Date());   // validates
        const schedule: Schedule = { id: randomUUID().slice(0, 6), cron, task, cwd: ctx.cwd, args: options, created: new Date().toISOString() };
        saveSchedules([...loadSchedules(), schedule]);
        out.write(`${p.green('✓')} Scheduled ${schedule.id}: "${task}" at ${cron} in ${ctx.cwd}\n`);
        out.write(p.gray('  It runs while the scheduler is running: codico schedule run') + '\n');
        if (!options.some(o => /^--(auto|allow-edits|allow-commands|yes)$/.test(o))) {
            out.write(p.yellow('  Without --auto (or --allow-edits/--allow-commands with --yes) the task can read and answer, but not change anything.') + '\n');
        }
        return 0;
    }
    if (action === 'remove') {
        const schedules = loadSchedules();
        const kept = schedules.filter(s => !s.id.startsWith(rest[0] ?? '\u0000'));
        if (kept.length === schedules.length) { throw new Error(`No schedule ${rest[0] ?? ''}`); }
        saveSchedules(kept);
        out.write(`${p.green('✓')} Removed ${schedules.length - kept.length} schedule(s)\n`);
        return 0;
    }
    if (action === 'run') {
        out.write(`${p.accent('●')} Scheduler running · ${loadSchedules().length} schedule(s) · ctrl+c to stop\n`);
        let lastMinute = '';
        while (!stop?.aborted) {
            const now = new Date();
            const minute = now.toISOString().slice(0, 16);
            if (minute !== lastMinute) {
                lastMinute = minute;
                const schedules = loadSchedules();
                let changed = false;
                for (const s of schedules) {
                    let due = false;
                    try { due = cronMatches(s.cron, now); } catch { continue; }
                    if (!due || s.lastRun?.slice(0, 16) === minute) { continue; }
                    const job = startJob(s.task, s.cwd, ['agent', s.task, ...s.args], process.argv[1], s.id);
                    s.lastRun = now.toISOString();
                    changed = true;
                    out.write(`${p.gray(now.toLocaleTimeString())} started job ${p.bold(job.id)} for schedule ${s.id}: ${s.task.slice(0, 60)}\n`);
                }
                if (changed) { saveSchedules(schedules); }
            }
            await new Promise<void>(resolve => { const timer = setTimeout(resolve, 15_000); stop?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
        }
        return 0;
    }
    throw new Error(`Unknown schedule action "${action}" (list, add, remove, run)`);
}
