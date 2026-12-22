/** Explicitly permissioned, SSRF-resistant public web tools for the terminal host. */
import * as http from 'node:http';
import * as https from 'node:https';
import { resolvePublicHttpUrl } from '../networkSecurity';
import { SEARXNG_JSON_OFF, SearchEngine, duckDuckGoRefused, engineName, parseBrave, parseDuckDuckGo, parseSearxng, renderResults, searchRequest, searxngBase } from '../webSearch';
import { fetchInstance } from '../searchInstance';
import { wrapUntrusted } from '../untrustedContent';
import type { CliApproval } from './nodeWorkspace';
import type { ToolCall } from '../toolParser';

const MAX_BODY = 1024 * 1024;

function download(address: string, headers: Record<string,string>, signal: AbortSignal, redirects = 3): Promise<string> {
    return resolvePublicHttpUrl(address).then(({url,lookup})=>new Promise<string>((resolve,reject)=>{
        if (signal.aborted) {reject(new Error('Stopped'));return;}
        const protocol=url.protocol==='https:'?https:http;
        const req=protocol.request(url,{
            method:'GET',headers:{'User-Agent':'CodicoCLI/1.0',Accept:'text/html,application/json,text/plain,*/*',...headers},
            lookup,timeout:15000,signal,
        },res=>{
            const status=res.statusCode??0;
            if(status>=300&&status<400&&res.headers.location){
                res.resume();
                if(redirects<=0){reject(new Error('Too many redirects'));return;}
                const next=new URL(res.headers.location,url).href;
                // Never forward provider API credentials across origins.
                const nextHeaders = new URL(next).origin === url.origin ? headers : {};
                download(next,nextHeaders,signal,redirects-1).then(resolve,reject);
                return;
            }
            if(status<200||status>=300){res.resume();reject(new Error('HTTP '+status));return;}
            const type=String(res.headers['content-type']??'').toLowerCase();
            if(!/text\/|application\/(json|xml|javascript|xhtml)/.test(type)){res.resume();reject(new Error('Unsupported response content-type: '+type));return;}
            const chunks:Buffer[]=[];
            let total=0;
            res.on('data',(chunk:Buffer)=>{
                total+=chunk.length;
                if(total>MAX_BODY){res.destroy(new Error('Response exceeds 1 MB'));return;}
                chunks.push(chunk);
            });
            res.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
            res.on('error',reject);
        });
        req.on('timeout',()=>req.destroy(new Error('Web request timed out')));
        req.on('error',reject);
        req.end();
    }));
}

function readable(html: string): string {
    return html.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi,' ')
        .replace(/<[^>]+>/g,' ').replace(/&nbsp;/gi,' ')
        .replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
        .replace(/[ \t]{2,}/g,' ').replace(/\n{3,}/g,'\n\n').trim().slice(0,12000);
}

/** The engine the person chose (auto: their SearXNG if set, else Brave with a key, else DuckDuckGo), and their SearXNG's address. */
export interface SearchChoice { engine: 'auto' | SearchEngine; searxngUrl?: string }

export class CliWeb {
    /** `choice` is read at each search, so a change of setting applies at once. */
    constructor(private readonly approve:CliApproval, private readonly choice:()=>SearchChoice=()=>({engine:'auto'})) {}

    /** Where a search goes now, or why it cannot go anywhere. */
    engine(): { engine: SearchEngine; base?: string; key?: string } | string {
        const { engine, searxngUrl } = this.choice();
        const base = searxngBase(searxngUrl ?? process.env.SEARXNG_URL);
        const key = process.env.BRAVE_SEARCH_API_KEY?.trim() || undefined;
        if (engine === 'searxng') { return base ? { engine, base } : 'SearXNG is chosen but its address is not set: codico config set searxngUrl http://localhost:8888'; }
        if (engine === 'brave') { return key ? { engine, key } : 'Brave Search is chosen but BRAVE_SEARCH_API_KEY is not set'; }
        if (engine === 'duckduckgo') { return { engine }; }
        return base ? { engine: 'searxng', base } : key ? { engine: 'brave', key } : { engine: 'duckduckgo' };
    }

    /** The engine in a few words, for /status and /web. */
    describe(): string {
        const chosen = this.engine();
        return typeof chosen === 'string' ? chosen : `${engineName(chosen.engine)}${chosen.base ? ` at ${chosen.base}` : ''}`;
    }

    async execute(tool:ToolCall, signal:AbortSignal):Promise<string> {
        if(tool.type==='fetch_url'){
            await resolvePublicHttpUrl(tool.url);
            if(!await this.approve('command','Read external webpage '+tool.url)){
                return 'Denied: external web fetch was not approved';
            }
            return wrapUntrusted('web '+tool.url,readable(await download(tool.url,{},signal)));
        }
        if(tool.type==='web_search'){
            const chosen=this.engine();
            if(typeof chosen==='string'){ return `Web search is not available: ${chosen}.`; }
            const {engine,base,key}=chosen;
            if(!await this.approve('command',`Search the web for ${tool.query.slice(0,400)} (sent to ${engineName(engine)}${base?` at ${base}`:''})`)){
                return 'Denied: web search was not approved';
            }
            const {url,headers}=searchRequest(engine,tool.query,key,base);
            let body:string;
            try { body=engine==='searxng'?await fetchInstance(url,headers,15_000,signal):await download(url,headers,signal); }
            catch(error){
                if(engine!=='searxng'){ throw error; }
                const message=(error as Error).message;
                return /HTTP 403/.test(message)?SEARXNG_JSON_OFF:`SearXNG at ${base} did not answer (${message}). Is it running?`;
            }
            if(engine==='duckduckgo'&&duckDuckGoRefused(body)){
                return 'Web search was declined by DuckDuckGo (it does this to automated searches at times). A search engine of your own avoids it: codico config set searxngUrl <your SearXNG address>; or set BRAVE_SEARCH_API_KEY for Brave.';
            }
            const results=engine==='brave'?parseBrave(body):engine==='searxng'?parseSearxng(body):parseDuckDuckGo(body);
            return wrapUntrusted(`web search (${engineName(engine)})`,renderResults(results).slice(0,12000));
        }
        return 'Web tool unavailable';
    }
}
