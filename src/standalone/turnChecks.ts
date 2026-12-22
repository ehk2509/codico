import { isDocumentationFile } from '../agentEfficiency';
import { assessCheck, classifyCheck, type CheckKind, type CheckOutcome } from '../patchPassport';
import type { ToolCall } from '../toolParser';

export interface CheckReport {
    status: 'passed' | 'failed' | 'unverified';
    files: string[];
    checks: Array<{ kind: CheckKind; outcome: CheckOutcome; detail: string }>;
    note: string;
}

export function changedCode(tool: ToolCall, output: string): boolean {
    return (tool.type === 'write_file' && output.startsWith('Wrote ')) || (tool.type === 'edit_file' && output.startsWith('Edited '));
}

/**
 * Observations belong to one user request. They survive history compaction.
 * Only real workspace writes start verification. Neither model prose nor test
 * output pasted into a file can mark a check as passed.
 */
export class TurnChecks {
    private readonly files = new Set<string>();
    private readonly checks = new Map<string, CheckReport['checks'][number]>();
    private readonly needsRerun = new Map<string, CheckKind>();
    private readonly prompted = new Set<CheckReport['status']>();
    private denied = false;

    observe(tool: ToolCall, output: string): void {
        if ((tool.type === 'edit_file' || tool.type === 'write_file') && changedCode(tool, output) && !isDocumentationFile(tool.filepath)) {
            this.files.add(tool.filepath);
            this.checks.clear();
            return;
        }
        // Work of other agents that came into the project is checked here like the agent's own.
        const brought = tool.type === 'team' ? /^\[team merge\] Brought in .*?'s? work: (.+)$/m.exec(output)?.[1].split(', ').filter(file => file !== 'nothing new' && !isDocumentationFile(file)) : undefined;
        if (brought?.length) { brought.forEach(file => this.files.add(file)); this.checks.clear(); return; }
        // A rename through the language server changed these files.
        const renamed = tool.type === 'lsp' && tool.action === 'rename' ? /^Rename .+ in \d+ files?: (.+)$/.exec(output)?.[1].split(', ').filter(file => !isDocumentationFile(file)) : undefined;
        if (renamed?.length) { renamed.forEach(file => this.files.add(file)); this.checks.clear(); return; }
        if (tool.type === 'browser_expect') {
            if (!this.files.size) { return; }
            const seen = /^\[browser_expect: (.*)\] (PASSED|FAILED): ([^\n]*)/.exec(output);
            if (!seen) { return; }
            const key = `browser: ${seen[1]}`;
            if (seen[2] === 'FAILED') { this.needsRerun.set(key, 'test'); this.checks.set(key, { kind: 'test', outcome: 'failed', detail: `browser check ${seen[1]}: ${seen[3]}` }); }
            else { this.needsRerun.delete(key); this.checks.set(key, { kind: 'test', outcome: 'passed', detail: `browser check ${seen[1]}` }); }
            return;
        }
        if (tool.type !== 'get_diagnostics' && tool.type !== 'run_terminal') { return; }
        if (output.startsWith('Denied:')) { this.denied = true; return; }
        if (!this.files.size) { return; }
        if (tool.type === 'get_diagnostics' && output.startsWith('Project-local TypeScript compiler not found')) { return; }
        // Keep directory, env and flags. Different packages can run identical test scripts.
        const command = tool.type === 'get_diagnostics' ? 'tsc --noEmit' : tool.command.trim();
        const kind = classifyCheck(command);
        if (!kind) { return; }
        // The result's first line: the exit code, then how the command ran (sandboxed) or that it ended early
        // (timed out, stopped), when it did; a command that ended early did not finish, whatever its code
        const exit = /^Exit code: (-?\d+)((?: \([a-z ]+\))*)\r?$/.exec(output.split('\n', 1)[0]);
        const finished = !!exit && !/\((?:timed out|stopped)\)/.test(exit[2]);
        const verdict = assessCheck(command, kind, finished ? Number(exit[1]) : null, output);
        if (verdict.outcome === 'failed') { this.needsRerun.set(command, kind); }
        if (verdict.outcome === 'passed') { this.needsRerun.delete(command); }
        this.checks.set(command, { kind, ...verdict });
    }

    report(): CheckReport | undefined {
        if (!this.files.size) { return undefined; }
        const files = [...this.files];
        const checks = [...this.checks.values()];
        const failed = checks.find(check => check.outcome === 'failed');
        if (failed) {
            return { status: 'failed', files, checks, note: `A post-edit ${failed.kind} check failed (${failed.detail}).` };
        }
        const unknown = checks.find(check => check.outcome === 'unknown');
        if (unknown) {
            return { status: 'unverified', files, checks, note: `Could not confirm the ${unknown.kind} result (${unknown.detail}).` };
        }
        const pending = this.needsRerun.values().next().value;
        if (pending) {
            return { status: 'unverified', files, checks, note: `A previously failing ${pending} check still needs a successful rerun on the latest edit.` };
        }
        const tests = checks.find(check => check.kind === 'test');
        if (tests || checks.length) {
            const note = !tests ? 'Static checks passed. No test run was confirmed.' : tests.detail.startsWith('browser check') ? `A ${tests.detail} passed.` : `Test command passed (${tests.detail}).`;
            return { status: 'passed', files, checks, note };
        }
        return { status: 'unverified', files, checks: [], note: this.denied
            ? 'Command approval declined. Changes remain unverified.'
            : 'No successful project check was observed after the last code edit.' };
    }

    /** At most one extra opportunity per problem, within the original request budget.
     * This never launches a command or grants permissions. */
    reminder(): string | undefined {
        const report = this.report();
        if (!report || report.status === 'passed' || this.denied || this.prompted.has(report.status)) { return undefined; }
        this.prompted.add(report.status);
        return '[System Verification] ' + report.note + ' ' + (report.status === 'failed'
            ? 'Use the actual failure output. If caused by this change, repair the cause and rerun the failing check. Do not weaken tests.'
            : 'Choose the smallest relevant existing test or project check covering the edit.') +
            ' Respect the user’s constraints. If checking is unwanted or blocked, explain the limitation and finish.';
    }
}
