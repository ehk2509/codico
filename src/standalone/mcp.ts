/**
 * Portable MCP client: local servers over stdio, remote ones over streamable HTTP. Starting a server and
 * calling its tools are gated by CLI approvals.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cp from 'node:child_process';
import * as readline from 'node:readline';
import { buildMcpEnvironment } from '../mcpEnvironment';
import { wrapUntrusted } from '../untrustedContent';
import type { CliApproval } from './nodeWorkspace';
import { McpAuthRequired, accessToken, refreshAccess, signIn, SignInOptions } from './mcpAuth';

/** How a configured server is doing, for /mcp. */
export type McpServerState = 'connected' | 'failed' | 'denied' | 'off' | 'sign-in';
export interface McpServerStatus {
    name: string;
    /** What it is: the command it runs, or its URL. */
    target: string;
    remote: boolean;
    state: McpServerState;
    tools: number;
    error?: string;
}

/** Lines kept of what a server said on stderr (and of its errors), for /mcp. */
const LOG_LINES = 200;

export interface StdioServerConfig {
    name: string; command: string; args: string[]; env: Record<string,string>;
    /** A remote server (streamable HTTP) instead of a command, with the headers it needs. */
    url?: string; headers?: Record<string,string>;
}
export interface StdioMcpTool {
    server: string;
    name: string;
    description: string;
    inputSchema: Record<string,unknown>;
}
type Pending = { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; cleanup: () => void };

function decodeConfigs(filename: string): StdioServerConfig[] {
    if (!fs.lstatSync(filename).isFile()) { throw new Error('MCP configuration must be a regular file'); }
    const raw = fs.readFileSync(filename, 'utf8');
    if (raw.length > 100_000) { throw new Error('MCP configuration too large'); }
    const object = JSON.parse(raw) as { mcpServers?: Record<string,unknown> };
    if (!object.mcpServers || typeof object.mcpServers !== 'object' || Array.isArray(object.mcpServers)) {
        throw new Error('MCP configuration needs an mcpServers object');
    }
    const result: StdioServerConfig[] = [];
    for (const [name, value] of Object.entries(object.mcpServers).slice(0, 20)) {
        if (!value || typeof value !== 'object' || !/^[\w.-]{1,64}$/.test(name)) { throw new Error('Invalid MCP server name: ' + name); }
        const cfg = value as Record<string,unknown>;
        const expand = (text: string): string => text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => process.env[variable] ?? '');
        if (typeof cfg.url === 'string') {
            if (!/^https?:\/\//i.test(cfg.url)) { throw new Error('MCP server ' + name + ': url must start with http:// or https://'); }
            if (cfg.headers !== undefined && (typeof cfg.headers !== 'object' || !cfg.headers || Array.isArray(cfg.headers) ||
                !Object.values(cfg.headers).every(x => typeof x === 'string'))) { throw new Error('Invalid MCP headers for ' + name); }
            const headers: Record<string,string> = {};
            for (const [key, val] of Object.entries(cfg.headers as Record<string,string> | undefined ?? {})) { headers[key] = expand(val); }
            result.push({ name, command: '', args: [], env: {}, url: cfg.url, headers });
            continue;
        }
        if (typeof cfg.command !== 'string' || !cfg.command.trim() ||
            (cfg.args !== undefined && (!Array.isArray(cfg.args) || !cfg.args.every(a => typeof a === 'string'))) ||
            (cfg.env !== undefined && (typeof cfg.env !== 'object' || !cfg.env || Array.isArray(cfg.env) ||
                !Object.values(cfg.env).every(x => typeof x === 'string')))) {
            throw new Error('Invalid MCP server configuration for ' + name);
        }
        const env: Record<string,string> = {};
        for (const [key, val] of Object.entries(cfg.env as Record<string,string> | undefined ?? {})) {
            env[key] = val.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, variable: string) => process.env[variable] ?? '');
        }
        result.push({ name, command: cfg.command, args: (cfg.args as string[] | undefined) ?? [], env });
    }
    return result;
}

export function loadMcpConfig(workspace: string, explicit?: string): StdioServerConfig[] {
    const file = explicit ? path.resolve(explicit) : ['.mcp.json','mcp.json'].map(f => path.join(workspace, f)).find(f => fs.existsSync(f));
    return file ? decodeConfigs(file) : [];
}

class Connection {
    private proc: cp.ChildProcessWithoutNullStreams | undefined;
    private id = 0;
    private readonly pending = new Map<number,Pending>();
    tools: StdioMcpTool[] = [];

    constructor(readonly cfg: StdioServerConfig, private readonly cwd: string, private readonly log: (line: string) => void = () => undefined) {}

    private clear(error: Error): void {
        for (const [id, p] of this.pending) {
            this.pending.delete(id); clearTimeout(p.timer); p.cleanup(); p.reject(error);
        }
    }
    private line(raw: string): void {
        if (raw.length > 2_000_000) { return; }
        let msg: Record<string,unknown>;
        try { msg = JSON.parse(raw) as Record<string,unknown>; } catch { return; }
        if (msg.method && msg.id !== undefined) {
            this.proc?.stdin.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'Unsupported server request'}}) + '\n');
            return;
        }
        if (typeof msg.id !== 'number') { return; }
        const pending = this.pending.get(msg.id);
        if (!pending) { return; }
        this.pending.delete(msg.id); clearTimeout(pending.timer); pending.cleanup();
        if (msg.error) { pending.reject(new Error('MCP response error: ' + JSON.stringify(msg.error).slice(0,600))); }
        else { pending.resolve(msg.result); }
    }
    /** Session id a streamable-HTTP server gave at initialization. */
    private session: string | undefined;

    /** One JSON-RPC exchange over HTTP: the answer comes as JSON or as an event stream. */
    private async post(method: string, params: unknown, signal?: AbortSignal, notification = false, retried = false): Promise<unknown> {
        const id = notification ? undefined : ++this.id;
        const timeout = AbortSignal.timeout(method === 'tools/call' ? 120_000 : 15_000);
        // A token from signing in (codico mcp login, or /mcp), unless the configuration sends its own.
        const own = Object.keys(this.cfg.headers ?? {}).some(name => name.toLowerCase() === 'authorization');
        const token = own ? undefined : await accessToken(this.cfg.url!);
        const response = await fetch(this.cfg.url!, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
                ...(this.session ? { 'mcp-session-id': this.session } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(this.cfg.headers ?? {}) },
            body: JSON.stringify(notification ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        this.session = response.headers.get('mcp-session-id') ?? this.session;
        if (response.status === 401 && !own) {
            await response.body?.cancel().catch(() => undefined);
            // An expired token is refreshed once; otherwise the server needs a sign-in.
            if (!retried && token && await refreshAccess(this.cfg.url!)) { return this.post(method, params, signal, notification, true); }
            this.log(`HTTP 401 for ${method}: sign-in needed`);
            throw new McpAuthRequired(this.cfg.name, response.headers.get('www-authenticate') ?? '');
        }
        if (notification) { await response.body?.cancel().catch(() => undefined); return undefined; }
        if (!response.ok) { this.log(`HTTP ${response.status} for ${method}`); throw new Error(`MCP server answered HTTP ${response.status}`); }
        const text = (await response.text()).slice(0, 4_000_000);
        const messages = (response.headers.get('content-type') ?? '').includes('text/event-stream')
            ? text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean)
            : [text];
        for (const raw of messages) {
            let message: Record<string,unknown>;
            try { message = JSON.parse(raw) as Record<string,unknown>; } catch { continue; }
            if (message.id !== id) { continue; }
            if (message.error) { throw new Error('MCP response error: ' + JSON.stringify(message.error).slice(0, 600)); }
            return message.result;
        }
        throw new Error('MCP server sent no answer to ' + method);
    }

    private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
        if (this.cfg.url) { return this.post(method, params, signal); }
        if (!this.proc || this.proc.exitCode !== null || signal?.aborted) { return Promise.reject(new Error('MCP server not running')); }
        const id = ++this.id;
        return new Promise((resolve,reject) => {
            const cleanup = () => signal?.removeEventListener('abort', onAbort);
            const onAbort = () => {
                const active = this.pending.get(id);
                if (active) {
                    this.pending.delete(id); clearTimeout(active.timer); cleanup();
                    this.proc?.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id,reason:'user cancelled'}})+'\n');
                    reject(new Error('MCP request aborted'));
                }
            };
            const timer = setTimeout(() => {
                this.pending.delete(id); cleanup(); reject(new Error('MCP timeout: '+method));
            }, method === 'tools/call' ? 120_000 : 15_000);
            this.pending.set(id,{resolve,reject,timer,cleanup});
            signal?.addEventListener('abort',onAbort,{once:true});
            this.proc!.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n', err => {
                if (err) { const p=this.pending.get(id); if(p){ this.pending.delete(id); clearTimeout(p.timer);p.cleanup();p.reject(err);} }
            });
        });
    }
    async connect(): Promise<void> {
        if (this.cfg.url) {
            const init=await this.request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'codico-cli',version:'1.0.0'}});
            if (!init || typeof init !== 'object') { throw new Error('Invalid MCP initialization'); }
            await this.post('notifications/initialized',{},undefined,true);
            await this.listTools();
            return;
        }
        const env=buildMcpEnvironment(this.cfg.env);
        let command=this.cfg.command;
        let args=this.cfg.args;
        if (process.platform === 'win32') {
            // npm/npx on Windows are .cmd shims, which cannot be spawned directly.
            // Start the canonical JavaScript entrypoint with Node instead of shell:true.
            const name=path.basename(command).toLowerCase().replace(/\.cmd$/, '');
            if (name==='npm'||name==='npx') {
                const script=path.join(path.dirname(process.execPath),'node_modules','npm','bin',
                    name==='npm'?'npm-cli.js':'npx-cli.js');
                if (!fs.existsSync(script)) { throw new Error('Could not locate the Windows npm launcher: '+script); }
                command=process.execPath;
                args=[script,...args];
            } else if (/\.cmd$/i.test(command)) {
                throw new Error('Windows .cmd MCP launchers are unsupported; configure node with its JavaScript script path');
            }
        }
        this.proc=cp.spawn(command,args,{cwd:this.cwd,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
        this.proc.on('error',err=>{this.log('could not start: '+err.message);this.clear(err);});
        this.proc.on('exit',(code)=>{this.log('exited with code '+code);this.clear(new Error('MCP exited with code '+code));});
        this.proc.stdin.on('error',()=>{});
        // What the server says on stderr is kept for /mcp (its log), not shown in the transcript.
        readline.createInterface({input:this.proc.stderr}).on('line',line=>this.log(line.slice(0,500)));
        const rl=readline.createInterface({input:this.proc.stdout});
        rl.on('line',line=>this.line(line));
        const init=await this.request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'codico-cli',version:'1.0.0'}});
        if (!init || typeof init !== 'object') { throw new Error('Invalid MCP initialization'); }
        this.proc.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}})+'\n');
        await this.listTools();
    }
    private async listTools(): Promise<void> {
        const listed=await this.request('tools/list',{}) as {tools?:unknown};
        if (!Array.isArray(listed?.tools)) { throw new Error('MCP tools/list response missing tools'); }
        this.tools=listed.tools.slice(0,100).filter((t):t is {name:string;description?:string;inputSchema?:Record<string,unknown>}=>
            !!t && typeof t==='object' && typeof t.name==='string').map(t=>({
            server:this.cfg.name,name:t.name,description:t.description??'',inputSchema:t.inputSchema??{type:'object',properties:{}}
        }));
    }
    async call(name:string,args:Record<string,unknown>,signal?:AbortSignal):Promise<string> {
        const value=await this.request('tools/call',{name,arguments:args},signal) as {content?:Array<{type?:string;text?:string}>;isError?:boolean};
        const data=(value.content??[]).filter(x=>x.type==='text').map(x=>x.text??'').join('\n').slice(0,12000);
        return (value.isError ? '[MCP tool error]\n' : '')+wrapUntrusted('MCP '+this.cfg.name+'/'+name,data);
    }
    async close():Promise<void> {
        const proc=this.proc;
        this.proc=undefined;
        this.clear(new Error('MCP connection closed'));
        if (!proc || proc.exitCode !== null) { return; }
        await new Promise<void>(resolve => {
            let finished=false;
            const done=()=>{if(finished)return;finished=true;clearTimeout(timer);resolve();};
            proc.once('exit',done);
            const timer=setTimeout(()=>{proc.kill('SIGKILL');done();},1500);
            if (!proc.kill()) {done();}
        });
    }
}

export class StdioMcp {
    private readonly connections=new Map<string,Connection>();
    readonly tools:StdioMcpTool[]=[];
    /** Every configured server, connected or not, with what happened to it. */
    private readonly servers=new Map<string,{cfg:StdioServerConfig;status:McpServerStatus;log:string[];challenge?:string}>();

    /** `disabled`: servers turned off for this folder (/mcp); they are listed but not started. */
    constructor(private readonly workspace:string,private readonly approve:CliApproval,private readonly disabled:ReadonlySet<string>=new Set()) {}

    private entry(cfg:StdioServerConfig){
        let entry=this.servers.get(cfg.name);
        if(!entry){
            entry={cfg,log:[],status:{name:cfg.name,target:cfg.url??[cfg.command,...cfg.args].join(' '),remote:!!cfg.url,state:'off',tools:0}};
            this.servers.set(cfg.name,entry);
        }
        entry.cfg=cfg;
        return entry;
    }

    /** Start (or connect to) servers; `trusted`: the user just asked for it in /mcp, so it is not asked again. */
    async connect(configs:StdioServerConfig[],trusted=false):Promise<string[]> {
        const issues:string[]=[];
        for(const cfg of configs){
            if (this.connections.has(cfg.name)) { continue; }
            const entry=this.entry(cfg);
            if (this.disabled.has(cfg.name)&&!trusted){entry.status={...entry.status,state:'off',tools:0,error:undefined};continue;}
            const accepted=trusted||await this.approve('command',cfg.url?'Connect to MCP server '+cfg.name+' at '+cfg.url:'Start MCP server '+cfg.name+': '+cfg.command+' '+cfg.args.join(' '));
            if (!accepted){entry.status={...entry.status,state:'denied',tools:0,error:'not approved'};issues.push('MCP server '+cfg.name+' not approved');continue;}
            const log=(line:string):void=>{entry.log.push(`${new Date().toISOString().slice(11,19)} ${line}`);if(entry.log.length>LOG_LINES){entry.log.shift();}};
            const c=new Connection(cfg,this.workspace,log);
            try {
                await c.connect();
                this.connections.set(cfg.name,c);this.tools.push(...c.tools);
                entry.status={...entry.status,state:'connected',tools:c.tools.length,error:undefined};
                entry.challenge=undefined;
                log(`connected, ${c.tools.length} tool${c.tools.length===1?'':'s'}`);
            }
            catch(error){
                await c.close();
                if(error instanceof McpAuthRequired){
                    entry.challenge=error.challenge;
                    entry.status={...entry.status,state:'sign-in',tools:0,error:'sign-in needed'};
                    issues.push(`MCP server ${cfg.name} needs you to sign in: type /mcp`);
                }else{
                    const message=error instanceof Error?error.message:String(error);
                    log('failed: '+message);
                    entry.status={...entry.status,state:'failed',tools:0,error:message.slice(0,300)};
                    issues.push('MCP '+cfg.name+': '+message);
                }
            }
        }
        return issues;
    }

    /** The configured servers and how each is doing. */
    get statuses():McpServerStatus[] { return [...this.servers.values()].map(entry=>({...entry.status})); }

    /** What a server said lately (its stderr, connection errors). */
    log(name:string):string[] { return [...(this.servers.get(name)?.log??[])]; }

    /** Stop a server and take its tools away (it stays configured). */
    async stop(name:string,state:McpServerState='off'):Promise<void> {
        const conn=this.connections.get(name);
        this.connections.delete(name);
        for(let i=this.tools.length-1;i>=0;i--){if(this.tools[i].server===name){this.tools.splice(i,1);}}
        await conn?.close();
        const entry=this.servers.get(name);
        if(entry){entry.status={...entry.status,state,tools:0,error:undefined};}
    }

    /** Stop and start a server again; returns what went wrong, if anything. */
    async restart(name:string):Promise<string|undefined> {
        const entry=this.servers.get(name);
        if(!entry){return 'No MCP server named '+name;}
        await this.stop(name);
        const [issue]=await this.connect([entry.cfg],true);
        return issue;
    }

    /** Sign in to a remote server in the browser, then connect to it again. */
    async signIn(name:string,options:SignInOptions):Promise<string|undefined> {
        const entry=this.servers.get(name);
        if(!entry?.cfg.url){return 'Only remote (http) MCP servers have a sign-in';}
        await signIn(entry.cfg.url,entry.challenge??'',options);
        return this.restart(name);
    }

    get prompt():string {
        if (!this.tools.length) {return '';}
        return 'Connected MCP tools (call with mcp_call using server, tool, args JSON object):\n'+
            this.tools.map(t=>'- '+t.server+'/'+t.name+': '+t.description.slice(0,160)+' '+JSON.stringify(t.inputSchema).slice(0,900)).join('\n');
    }
    async call(server:string,tool:string,args:Record<string,unknown>,signal:AbortSignal):Promise<string> {
        const conn=this.connections.get(server);
        if (!conn || !this.tools.some(t=>t.server===server && t.name===tool)){return 'MCP tool not connected: '+server+'/'+tool;}
        if (!await this.approve('command','Call MCP tool '+server+'/'+tool+' with '+JSON.stringify(args).slice(0,1500))) {
            return 'Denied: MCP tool request not approved';
        }
        return conn.call(tool,args,signal);
    }
    async close():Promise<void> {
        await Promise.all([...this.connections.values()].map(c=>c.close()));
        this.connections.clear();this.tools.length=0;
    }
}
