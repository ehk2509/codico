import * as vscode from 'vscode';
import { BrowserManager } from './browserManager';
import { McpManager } from './mcpManager';
import {
    BrowserNavigateTool, BrowserClickTool, BrowserTypeTool, BrowserGetTextTool,
    FetchUrlTool, WebSearchTool, GetDiagnosticsTool, McpCallTool, LspSymbolTool, DebugGetVariablesTool,
} from './toolParser';
import { fetchPublicRaw, fetchPublicText } from './urlFetcher';
import { duckDuckGoRefused, engineName, parseBrave, parseDuckDuckGo, renderResults, SearchEngine, searchRequest, parseSearxng, searxngBase, SEARXNG_JSON_OFF } from './webSearch';
import { fetchInstance } from './searchInstance';
import { resolveSymbol } from './symbolProvider';
import { ExtensionMessage } from './chatProtocol';
import { isWorkspaceUriAllowed, resolveWorkspaceToolPath } from './workspaceSecurity';
import { wrapUntrusted } from './untrustedContent';

/**
 * Owns tools whose effects cross the core workspace file/terminal boundary:
 * browser automation, public HTTP fetches, MCP, LSP diagnostics/symbols and DAP.
 *
 * Keeping these handlers outside AgentProvider makes the agent loop an orchestrator
 * instead of the implementation home for every tool family.
 */

/** Largest MCP result passed to the model. */
const MCP_RESULT_MAX_CHARS = 20_000;
/** The name under which the search key is kept in the editor's secret storage. */
export const WEB_SEARCH_KEY = 'codico.webSearchKey';

export class ExternalToolRuntime {
    private readonly _browser = new BrowserManager();
    private _allowAllExternal = false;
    private _evaluationMode = false;

    constructor(
        private readonly _mcp: McpManager,
        private readonly _post: (message: ExtensionMessage) => void,
    ) {}

    public setEvaluationMode(enabled: boolean): void {
        this._evaluationMode = enabled;
        this._allowAllExternal = enabled;
    }

    public resetTurnPermissions(): void {
        this._allowAllExternal = this._evaluationMode;
        this._untrustedContentSeen = false;
    }

    /** True once external content (web, browser, MCP) has been returned to the model this turn. */
    public get untrustedContentSeen(): boolean { return this._untrustedContentSeen; }
    private _untrustedContentSeen = false;

    private _untrusted(source: string, text: string): string {
        this._untrustedContentSeen = true;
        return wrapUntrusted(source, text);
    }

    public setAllowPrivateNetwork(allow: boolean): void {
        this._browser.setAllowPrivateNetwork(allow);
    }

    /** The browser itself, for the checks of end-to-end verification. */
    public get browser(): BrowserManager { return this._browser; }

    /**
     * Told of each browser step with its screenshot (the verification evidence). Set for a task;
     * returns a line for the model (where the screenshot was saved), or nothing.
     */
    public onBrowserStep?: (step: { action: string; target: string; url: string; screenshot: Buffer; text: string }) => void;

    /** After a step: the screenshot for the chat and the evidence, and the errors the page logged meanwhile. */
    private async _afterStep(msgId: string, action: string, target: string): Promise<string> {
        const shot = await this._sendBrowserScreenshot(msgId).catch(() => undefined);
        if (shot && this.onBrowserStep) {
            const text = await this._browser.getText().catch(() => '');
            this.onBrowserStep({ action, target, url: this._browser.currentUrl, screenshot: shot, text: text.slice(0, 600) });
        }
        const errors = this._browser.takeErrors();
        return errors.length ? `\nErrors in the page since the last step (${errors.length}):\n${errors.slice(0, 8).map(e => `- ${e}`).join('\n')}` : '';
    }

    /** An app Codico started on this machine: browsing it needs no confirmation, it touches nothing outside. */
    private _ownApp(url: string): boolean { return this._browser.isAllowedOrigin(url); }

    public async closeBrowser(): Promise<void> {
        await this._browser.close();
    }

    private async _confirmExternalAction(action: string, detail: string): Promise<boolean> {
        if (this._allowAllExternal) { return true; }

        const choice = await vscode.window.showWarningMessage(
            `Codico wants to ${action}.`,
            {
                modal: true,
                detail: `${detail}\n\nThis action can affect systems outside the current workspace.`,
            },
            'Allow Once',
            'Allow External Actions This Turn'
        );

        if (choice === 'Allow External Actions This Turn') {
            this._allowAllExternal = true;
            return true;
        }
        return choice === 'Allow Once';
    }

    public async _handleBrowserNavigate(tool: BrowserNavigateTool, msgId: string): Promise<string> {
        if (!this._ownApp(tool.url) && !await this._confirmExternalAction('navigate the browser', tool.url)) {
            return `[browser_navigate: ${tool.url}] Denied by user`;
        }
        try {
            const result = await this._browser.navigate(tool.url);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_navigate', label: result.title || tool.url, success: true });
            // Take and send a screenshot automatically after navigation
            const after = await this._afterStep(msgId, 'navigate', tool.url);
            return `[browser_navigate] ${result.text}. Page title: "${result.title}"\nCurrent URL: ${result.currentUrl}${after}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_navigate', label: tool.url, success: false, error: message });
            return `[browser_navigate: ${tool.url}] ERROR: ${message}`;
        }
    }

    public async _handleBrowserClick(tool: BrowserClickTool, msgId: string): Promise<string> {
        if (!this._ownApp(this._browser.currentUrl) && !await this._confirmExternalAction('click in the browser', tool.selector)) {
            return `[browser_click: ${tool.selector}] Denied by user`;
        }
        try {
            const result = await this._browser.click(tool.selector);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_click', label: tool.selector, success: true });
            return `[browser_click] ${result}${await this._afterStep(msgId, 'click', tool.selector)}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_click', label: tool.selector, success: false, error: message });
            return `[browser_click: ${tool.selector}] ERROR: ${message}`;
        }
    }

    public async _handleBrowserType(tool: BrowserTypeTool, msgId: string): Promise<string> {
        const preview = tool.text.length > 120 ? tool.text.slice(0, 120) + '…' : tool.text;
        if (!this._ownApp(this._browser.currentUrl) && !await this._confirmExternalAction('type into the browser', `${tool.selector} → "${preview}"`)) {
            return `[browser_type: ${tool.selector}] Denied by user`;
        }
        try {
            const result = await this._browser.typeText(tool.selector, tool.text, tool.submit ?? false);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_type', label: `${tool.selector} → "${tool.text}"`, success: true });
            return `[browser_type] ${result}${await this._afterStep(msgId, 'type', `${tool.selector} → "${preview}"`)}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_type', label: tool.selector, success: false, error: message });
            return `[browser_type: ${tool.selector}] ERROR: ${message}`;
        }
    }

    public async _handleBrowserGetText(tool: BrowserGetTextTool, msgId: string): Promise<string> {
        try {
            const text = await this._browser.getText(tool.selector);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_get_text', label: tool.selector ?? 'page', success: true });
            return `[browser_get_text: ${tool.selector ?? 'page'}]\n${this._untrusted('browser page', text)}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_get_text', label: tool.selector ?? 'page', success: false, error: message });
            return `[browser_get_text] ERROR: ${message}`;
        }
    }

    public async _handleBrowserScreenshot(msgId: string): Promise<string> {
        try {
            await this._sendBrowserScreenshot(msgId);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_screenshot', label: 'screenshot', success: true });
            return `[browser_screenshot] Screenshot captured and displayed in chat.`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'browser_screenshot', label: 'screenshot', success: false, error: message });
            return `[browser_screenshot] ERROR: ${message}`;
        }
    }

    private async _sendBrowserScreenshot(msgId: string): Promise<Buffer> {
        const buf = await this._browser.screenshot();
        const dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
        this._post({ type: 'browserScreenshot', id: msgId, dataUrl, url: this._browser.currentUrl });
        return buf;
    }

    /** Where the key of a search engine that needs one is kept (the editor's secret storage). */
    public searchKey?: () => PromiseLike<string | undefined>;

    public async _handleWebSearch(tool: WebSearchTool, msgId: string): Promise<string> {
        const label = tool.query.length > 80 ? tool.query.slice(0, 80) + '\u2026' : tool.query;
        const fail = (message: string) => {
            this._post({ type: 'toolResult', id: msgId, tool: 'web_search', label, success: false, error: message });
            return `[web_search: ${tool.query}] ERROR: ${message}`;
        };
        const setting = vscode.workspace.getConfiguration('codico').get<string>('webSearch', 'duckduckgo');
        if (setting === 'off') { return fail('Web search is turned off (the codico.webSearch setting). Ask the user for an address, or work from what is in the workspace.'); }
        const engine: SearchEngine = setting === 'brave' ? 'brave' : setting === 'searxng' ? 'searxng' : 'duckduckgo';
        const key = engine === 'brave' ? (await this.searchKey?.())?.trim() : undefined;
        if (engine === 'brave' && !key) { return fail('Brave Search is selected but no key is set. The user can set one with "Codico: Set Web Search Key", or choose DuckDuckGo in the codico.webSearch setting.'); }
        const base = engine === 'searxng' ? searxngBase(vscode.workspace.getConfiguration('codico').get<string>('searxngUrl', '')) : undefined;
        if (engine === 'searxng' && !base) { return fail('SearXNG is selected but codico.searxngUrl is not set to its address (e.g. http://localhost:8888).'); }
        // The words of the query leave the machine: asked like any other request to the outside
        if (!await this._confirmExternalAction('search the web', `"${tool.query}"\n\nThe query is sent to ${engineName(engine)}.`)) {
            return `[web_search: ${tool.query}] Denied by user`;
        }
        try {
            const request = searchRequest(engine, tool.query, key, base);
            // One's own SearXNG is often on this machine: only its configured address is reached.
            const body = engine === 'searxng' ? await fetchInstance(request.url, request.headers) : await fetchPublicRaw(request.url, request.headers);
            if (engine === 'duckduckgo' && duckDuckGoRefused(body)) {
                return fail('DuckDuckGo declined the request (it does this to automated searches at times). Try again later, or the user can switch to Brave Search with a key in the codico.webSearch setting.');
            }
            const results = engine === 'brave' ? parseBrave(body) : engine === 'searxng' ? parseSearxng(body) : parseDuckDuckGo(body);
            this._post({ type: 'toolResult', id: msgId, tool: 'web_search', label: `${label} \u2014 ${results.length} result${results.length === 1 ? '' : 's'}`, success: true });
            return `[web_search: ${tool.query}] ${engineName(engine)}\n${this._untrusted(`web search results from ${engineName(engine)}`, renderResults(results))}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            return fail(/^HTTP 4(?:01|03)$/.test(message) && engine === 'brave' ? 'Brave Search refused the key. The user can set another with "Codico: Set Web Search Key".'
                : engine === 'searxng' ? (/^HTTP 403$/.test(message) ? SEARXNG_JSON_OFF : `SearXNG at ${base} did not answer (${message}). Is it running?`) : message);
        }
    }

    public async _handleFetchUrl(tool: FetchUrlTool, msgId: string): Promise<string> {
        if (!await this._confirmExternalAction('fetch a URL', tool.url)) {
            return `[fetch_url: ${tool.url}] Denied by user`;
        }

        try {
            const text = await fetchPublicText(tool.url);
            this._post({ type: 'toolResult', id: msgId, tool: 'fetch_url', label: tool.url, success: true });
            return `[fetch_url: ${tool.url}]\n${this._untrusted(tool.url, text)}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'fetch_url', label: tool.url, success: false, error: message });
            return `[fetch_url: ${tool.url}] ERROR: ${message}`;
        }
    }

    public async _handleGetDiagnostics(tool: GetDiagnosticsTool, msgId: string): Promise<string> {
        try {
            let pairs: [vscode.Uri, readonly vscode.Diagnostic[]][];

            if (tool.filepath) {
                const target = await resolveWorkspaceToolPath(tool.filepath);
                pairs = [[target.uri, vscode.languages.getDiagnostics(target.uri)]];
            } else {
                pairs = [];
                for (const pair of vscode.languages.getDiagnostics()) {
                    if (await isWorkspaceUriAllowed(pair[0])) {
                        pairs.push(pair);
                    }
                }
            }

            const lines: string[] = [];
            let count = 0;
            for (const [uri, diags] of pairs) {
                const relPath = vscode.workspace.asRelativePath(uri);
                for (const d of diags) {
                    if (count >= 50) { lines.push('… (truncated at 50)'); break; }
                    const sev = ['🔴 ERROR', '⚠️ WARN', 'ℹ️ INFO', '💡 HINT'][d.severity] ?? 'DIAG';
                    lines.push(`${relPath}:${d.range.start.line + 1}:${d.range.start.character + 1}: ${sev}: ${d.message}`);
                    count++;
                }
                if (count >= 50) { break; }
            }

            const label = tool.filepath ?? 'workspace';
            this._post({ type: 'toolResult', id: msgId, tool: 'get_diagnostics', label, success: true });
            return lines.length === 0
                ? `[get_diagnostics: ${label}] No diagnostics — workspace is clean!`
                : `[get_diagnostics: ${label}]\n${lines.join('\n')}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'get_diagnostics', label: tool.filepath ?? 'workspace', success: false, error: message });
            return `[get_diagnostics] ERROR: ${message}`;
        }
    }

    public async _handleMcpCall(tool: McpCallTool, msgId: string, signal?: AbortSignal): Promise<string> {
        const label = `${tool.server}/${tool.tool}`;
        if (!await this._confirmExternalAction('call an MCP tool', label)) {
            return `[mcp_call: ${label}] Denied by user`;
        }
        try {
            const result = await this._mcp.callTool(tool.server, tool.tool, tool.args, signal);
            // Flatten content parts to a single string
            const full = (result?.content ?? [])
                .map(part => {
                    if (part.type === 'text') { return part.text ?? ''; }
                    if (part.type === 'image') { return `[image: ${part.mimeType ?? 'unknown'}]`; }
                    return `[${part.type}]`;
                })
                .join('\n');
            // Capped like terminal output: the result is resent with every later request of the task
            const text = full.length > MCP_RESULT_MAX_CHARS
                ? `${full.slice(0, MCP_RESULT_MAX_CHARS)}\n… (${(full.length - MCP_RESULT_MAX_CHARS).toLocaleString('en-US')} more characters omitted; ask the tool for a narrower result)`
                : full;
            const isError = result?.isError === true;
            this._post({ type: 'toolResult', id: msgId, tool: 'mcp_call', label, success: !isError, error: isError ? text : undefined });
            return isError
                ? `[mcp_call: ${label}] ERROR:\n${this._untrusted('MCP ' + label, text)}`
                : `[mcp_call: ${label}]\n${this._untrusted('MCP ' + label, text)}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'mcp_call', label, success: false, error: message });
            return `[mcp_call: ${label}] ERROR: ${message}`;
        }
    }

    public async _handleLspSymbol(tool: LspSymbolTool, msgId: string): Promise<string> {
        const label = `lsp: ${tool.query}`;
        try {
            const symbols = await resolveSymbol(tool.query, 8);
            if (symbols.length === 0) {
                this._post({ type: 'toolResult', id: msgId, tool: 'lsp_symbol', label, success: true });
                return `[lsp_symbol: "${tool.query}"] No symbols found.`;
            }
            const lines = symbols.map(s => {
                const parts = [`### ${s.kind} \`${s.name}\`  —  ${s.definedIn}:${s.definedAtLine}`];
                if (s.typeInfo) { parts.push(s.typeInfo); }
                if (s.definitionSnippet) { parts.push(`\`\`\`\n${s.definitionSnippet}\n\`\`\``); }
                return parts.join('\n');
            });
            this._post({ type: 'toolResult', id: msgId, tool: 'lsp_symbol', label, success: true });
            return `[lsp_symbol: "${tool.query}"]\n${lines.join('\n\n')}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'lsp_symbol', label, success: false, error: message });
            return `[lsp_symbol: "${tool.query}"] ERROR: ${message}`;
        }
    }

    // ── Debug tools ───────────────────────────────────────────────────────────

    public async _handleDebugGetVariables(tool: DebugGetVariablesTool, msgId: string): Promise<string> {
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_variables', label: 'variables', success: false, error: 'No active debug session' });
            return '[debug_get_variables] No active debug session. Start a debug session first.';
        }

        try {
            // Get stack frames for the current thread
            const threadsResp = await session.customRequest('threads', {}) as { threads: Array<{ id: number; name: string }> };
            if (!threadsResp.threads || threadsResp.threads.length === 0) {
                this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_variables', label: 'variables', success: false, error: 'No threads' });
                return '[debug_get_variables] No threads found in the current debug session.';
            }

            const threadId = threadsResp.threads[0].id;
            const stackResp = await session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 20 }) as { stackFrames: Array<{ id: number; name: string; source?: { name?: string }; line: number }> };
            const frames = stackResp.stackFrames ?? [];
            // DAP frameIds are opaque identifiers, not array indices — find by id, fall back to top frame
            const targetFrame = (tool.frameId != null ? frames.find(f => f.id === tool.frameId) : undefined) ?? frames[0];
            if (!targetFrame) {
                this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_variables', label: 'variables', success: false, error: 'No stack frames' });
                return '[debug_get_variables] No stack frames available.';
            }

            // Get scopes for the selected frame
            const scopesResp = await session.customRequest('scopes', { frameId: targetFrame.id }) as { scopes: Array<{ name: string; variablesReference: number; expensive: boolean }> };
            const scopes = scopesResp.scopes ?? [];

            const lines: string[] = [`Frame: ${targetFrame.name} (${targetFrame.source?.name ?? '?'}:${targetFrame.line})`];

            for (const scope of scopes) {
                if (scope.expensive) { continue; } // skip large scopes like Globals
                const varsResp = await session.customRequest('variables', { variablesReference: scope.variablesReference }) as { variables: Array<{ name: string; value: string; type?: string; variablesReference: number }> };
                const vars = varsResp.variables ?? [];
                if (vars.length === 0) { continue; }
                lines.push(`\n[${scope.name}]`);
                for (const v of vars.slice(0, 50)) {
                    const typeTag = v.type ? ` (${v.type})` : '';
                    lines.push(`  ${v.name}${typeTag} = ${v.value}`);
                }
            }

            const output = lines.join('\n');
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_variables', label: 'variables', success: true });
            return `[debug_get_variables]\n${output}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_variables', label: 'variables', success: false, error: message });
            return `[debug_get_variables] ERROR: ${message}`;
        }
    }

    public async _handleDebugGetCallstack(msgId: string): Promise<string> {
        const session = vscode.debug.activeDebugSession;
        if (!session) {
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_callstack', label: 'call stack', success: false, error: 'No active debug session' });
            return '[debug_get_callstack] No active debug session.';
        }

        try {
            const threadsResp = await session.customRequest('threads', {}) as { threads: Array<{ id: number; name: string }> };
            const lines: string[] = [];

            for (const thread of threadsResp.threads ?? []) {
                lines.push(`Thread ${thread.id}: ${thread.name}`);
                const stackResp = await session.customRequest('stackTrace', { threadId: thread.id, startFrame: 0, levels: 30 }) as { stackFrames: Array<{ id: number; name: string; source?: { name?: string; path?: string }; line: number; column: number }> };
                for (let i = 0; i < (stackResp.stackFrames ?? []).length; i++) {
                    const f = stackResp.stackFrames[i];
                    const loc = f.source?.name ? `${f.source.name}:${f.line}:${f.column}` : `frame ${f.id}`;
                    lines.push(`  #${i}  ${f.name}  —  ${loc}`);
                }
            }

            const output = lines.join('\n') || '(no stack frames)';
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_callstack', label: 'call stack', success: true });
            return `[debug_get_callstack]\n${output}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_get_callstack', label: 'call stack', success: false, error: message });
            return `[debug_get_callstack] ERROR: ${message}`;
        }
    }

    public async _handleDebugListBreakpoints(msgId: string): Promise<string> {
        try {
            const breakpoints = vscode.debug.breakpoints;
            if (breakpoints.length === 0) {
                this._post({ type: 'toolResult', id: msgId, tool: 'debug_list_breakpoints', label: 'breakpoints', success: true });
                return '[debug_list_breakpoints] No breakpoints set.';
            }

            const lines: string[] = [];
            for (const bp of breakpoints) {
                if (bp instanceof vscode.SourceBreakpoint) {
                    const rel = vscode.workspace.asRelativePath(bp.location.uri);
                    const line = bp.location.range.start.line + 1;
                    const col = bp.location.range.start.character + 1;
                    const cond = bp.condition ? `  condition: ${bp.condition}` : '';
                    const hitCond = bp.hitCondition ? `  hitCondition: ${bp.hitCondition}` : '';
                    const enabled = bp.enabled ? '' : '  [DISABLED]';
                    lines.push(`${rel}:${line}:${col}${enabled}${cond}${hitCond}`);
                } else if (bp instanceof vscode.FunctionBreakpoint) {
                    const enabled = bp.enabled ? '' : '  [DISABLED]';
                    lines.push(`function: ${bp.functionName}${enabled}`);
                }
            }

            this._post({ type: 'toolResult', id: msgId, tool: 'debug_list_breakpoints', label: `${breakpoints.length} breakpoint(s)`, success: true });
            return `[debug_list_breakpoints] ${breakpoints.length} breakpoint(s):\n${lines.join('\n')}`;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._post({ type: 'toolResult', id: msgId, tool: 'debug_list_breakpoints', label: 'breakpoints', success: false, error: message });
            return `[debug_list_breakpoints] ERROR: ${message}`;
        }
    }
}
