import { ToolLoopGuard } from '../toolLoopGuard';
import { toolFingerprint, type ToolCall } from '../toolParser';
import { changedCode, TurnChecks } from './turnChecks';

// Only local, side-effect-free operations. Diagnostics can launch a compiler.
// External tools, delegation and approval prompts must never overlap a batch.
// Delegated helpers are read-only, so several run side by side like reads.
const READS = new Set<ToolCall['type']>(['read_file', 'find_files', 'list_directory', 'search_files', 'search_code', 'lsp_symbol', 'delegate']);
const WIDTH = 4;
type Request = ToolCall | string;
type Execute = (tool: ToolCall) => Promise<string>;
const STOPPED = 'Stopped before execution';

/** One scheduler per turn. Both native and text calls receive a result in input order. */
export class ToolBatch {
    readonly checks = new TurnChecks();
    private readonly guard = new ToolLoopGuard();
    private stalled = 0;

    async run(requests: Request[], signal: AbortSignal, execute: Execute): Promise<string[]> {
        const results: string[] = new Array(requests.length).fill(STOPPED);
        let ran = false;
        let blocked = false;
        const runOne = async (tool: ToolCall, index: number) => {
            if (signal.aborted) { return; }
            if (blocked || this.guard.check(tool).loop) {
                blocked = true;
                results[index] = '[System] Skipped repeated call or dependent action. Use the existing result, change approach, or report a blocker.';
                return;
            }
            ran = true;
            const output = await execute(tool);
            results[index] = output;
            if (changedCode(tool, output) || (tool.type === 'run_terminal' && output.startsWith('Exit code:'))) { this.guard.ran(tool); }
            this.checks.observe(tool, output);
        };
        for (let at = 0; at < requests.length && !signal.aborted;) {
            const first = requests[at];
            if (typeof first === 'string') { results[at++] = first; continue; }
            if (!READS.has(first.type)) { await runOne(first, at++); continue; }
            const unique = new Map<string, number>();
            const duplicates = new Map<number, number>();
            while (at < requests.length) {
                const tool = requests[at];
                if (typeof tool === 'string' || !READS.has(tool.type)) { break; }
                const key = toolFingerprint(tool);
                const previous = unique.get(key);
                if (previous === undefined) { unique.set(key, at); } else { duplicates.set(at, previous); }
                at++;
            }
            const indices = [...unique.values()];
            for (let i = 0; i < indices.length && !signal.aborted; i += WIDTH) {
                await Promise.all(indices.slice(i, i + WIDTH).map(index => runOne(requests[index] as ToolCall, index)));
            }
            for (const [index, original] of duplicates) { results[index] = results[original]; }
        }
        this.stalled = ran ? 0 : this.stalled + 1;
        return results;
    }

    get stuck(): boolean { return this.stalled >= 3; }
}
