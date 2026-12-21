/**
 * Signing in to remote MCP servers that use OAuth (the MCP authorization flow): the server's protected
 * resource metadata names its authorization server; Codico registers itself there (dynamic client
 * registration), opens the sign-in page in the browser with PKCE, receives the code on a loopback
 * address and exchanges it for tokens. Tokens are kept in ~/.codico/mcp-auth.json, readable by the user
 * only, and refreshed when they expire.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AddressInfo } from 'node:net';
import { codicoHome } from './projectContext';

/** Raised when a server answers 401: it needs a sign-in (or a new one). */
export class McpAuthRequired extends Error {
    constructor(readonly server: string, readonly challenge: string) {
        super(`MCP server ${server} needs you to sign in`);
    }
}

export interface StoredToken {
    accessToken: string;
    refreshToken?: string;
    /** Milliseconds since 1970; undefined: the server did not say. */
    expiresAt?: number;
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    resource: string;
}

type Fetch = typeof fetch;

function tokenFile(): string { return path.join(codicoHome(), 'mcp-auth.json'); }

/** The server's URL as tokens are filed under it (no fragment, no trailing slash). */
export function canonicalResource(url: string): string {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href.replace(/\/$/, '');
}

function readTokens(): Record<string, StoredToken> {
    try {
        const parsed = JSON.parse(fs.readFileSync(tokenFile(), 'utf8')) as Record<string, StoredToken>;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
}

function writeTokens(all: Record<string, StoredToken>): void {
    const file = tokenFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* a file system without permissions */ }
}

export function storedToken(url: string): StoredToken | undefined {
    return readTokens()[canonicalResource(url)];
}

/** Forget the tokens of a server (sign out); true when there were some. */
export function forgetToken(url: string): boolean {
    const all = readTokens();
    const key = canonicalResource(url);
    if (!all[key]) { return false; }
    delete all[key];
    writeTokens(all);
    return true;
}

function saveToken(url: string, token: StoredToken): void {
    const all = readTokens();
    all[canonicalResource(url)] = token;
    writeTokens(all);
}

async function tokenRequest(endpoint: string, form: Record<string, string>, fetchImpl: Fetch): Promise<{ access_token: string; refresh_token?: string; expires_in?: number }> {
    const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
    if (!response.ok || typeof body.access_token !== 'string') {
        const reason = typeof body.error_description === 'string' ? body.error_description : typeof body.error === 'string' ? body.error : `HTTP ${response.status}`;
        throw new Error('The sign-in was refused: ' + reason.slice(0, 300));
    }
    return body as { access_token: string; refresh_token?: string; expires_in?: number };
}

/** A fresh access token from the refresh token; undefined when there is none or it no longer works. */
export async function refreshAccess(url: string, fetchImpl: Fetch = fetch): Promise<string | undefined> {
    const token = storedToken(url);
    if (!token?.refreshToken) { return undefined; }
    try {
        const fresh = await tokenRequest(token.tokenEndpoint, {
            grant_type: 'refresh_token', refresh_token: token.refreshToken, client_id: token.clientId, resource: token.resource,
            ...(token.clientSecret ? { client_secret: token.clientSecret } : {}),
        }, fetchImpl);
        saveToken(url, { ...token, accessToken: fresh.access_token, refreshToken: fresh.refresh_token ?? token.refreshToken,
            expiresAt: fresh.expires_in ? Date.now() + fresh.expires_in * 1000 : undefined });
        return fresh.access_token;
    } catch { return undefined; }
}

/** The access token to send to the server: the stored one, refreshed first when it has expired. */
export async function accessToken(url: string, fetchImpl: Fetch = fetch): Promise<string | undefined> {
    const token = storedToken(url);
    if (!token) { return undefined; }
    if (token.expiresAt && token.expiresAt - 60_000 < Date.now()) { return (await refreshAccess(url, fetchImpl)) ?? undefined; }
    return token.accessToken;
}

async function getJson(url: string, fetchImpl: Fetch): Promise<Record<string, unknown> | undefined> {
    try {
        const response = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
        if (!response.ok) { await response.body?.cancel().catch(() => undefined); return undefined; }
        const body = await response.json() as unknown;
        return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
    } catch { return undefined; }
}

/** `resource_metadata="…"` and `scope="…"` from a WWW-Authenticate: Bearer challenge. */
export function parseChallenge(header: string): { resourceMetadata?: string; scope?: string } {
    const value = (name: string): string | undefined => new RegExp(`${name}="([^"]*)"`, 'i').exec(header)?.[1];
    return { resourceMetadata: value('resource_metadata'), scope: value('scope') };
}

/** Well-known addresses for an issuer, path included (RFC 8414 puts the path after the well-known part). */
function metadataUrls(issuer: string): string[] {
    const url = new URL(issuer);
    const tail = url.pathname.replace(/\/$/, '');
    const urls = [`${url.origin}/.well-known/oauth-authorization-server${tail}`, `${url.origin}/.well-known/openid-configuration${tail}`];
    if (tail) { urls.push(`${url.origin}${tail}/.well-known/openid-configuration`); }
    return urls;
}

export interface Endpoints { authorization: string; token: string; registration?: string; scope?: string; resource: string }

/** Where to sign in for this server: from its 401 challenge, its metadata, or the defaults of the first MCP auth spec. */
export async function discover(serverUrl: string, challenge: string, fetchImpl: Fetch = fetch): Promise<Endpoints> {
    const resource = canonicalResource(serverUrl);
    const { resourceMetadata, scope } = parseChallenge(challenge);
    const origin = new URL(serverUrl).origin;
    const pathPart = new URL(serverUrl).pathname.replace(/\/$/, '');
    let protectedResource: Record<string, unknown> | undefined;
    for (const candidate of [resourceMetadata, `${origin}/.well-known/oauth-protected-resource${pathPart}`, `${origin}/.well-known/oauth-protected-resource`]) {
        if (!candidate) { continue; }
        protectedResource = await getJson(candidate, fetchImpl);
        if (protectedResource) { break; }
    }
    const servers = protectedResource?.authorization_servers;
    const issuer = Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : origin;
    let metadata: Record<string, unknown> | undefined;
    for (const candidate of metadataUrls(issuer)) {
        metadata = await getJson(candidate, fetchImpl);
        if (metadata) { break; }
    }
    const base = new URL(issuer).origin;
    const scopes = Array.isArray(protectedResource?.scopes_supported) ? (protectedResource!.scopes_supported as unknown[]).filter(s => typeof s === 'string').join(' ') : undefined;
    return {
        authorization: typeof metadata?.authorization_endpoint === 'string' ? metadata.authorization_endpoint : `${base}/authorize`,
        token: typeof metadata?.token_endpoint === 'string' ? metadata.token_endpoint : `${base}/token`,
        registration: typeof metadata?.registration_endpoint === 'string' ? metadata.registration_endpoint : metadata ? undefined : `${base}/register`,
        scope: scope || scopes || undefined,
        resource,
    };
}

export interface SignInOptions {
    /** Opens the sign-in page (the browser); the URL is also given to onUrl, to print. */
    open: (url: string) => void;
    onUrl?: (url: string) => void;
    signal?: AbortSignal;
    /** How long to wait for the browser (default 5 minutes). */
    timeoutMs?: number;
    fetch?: Fetch;
}

const base64url = (data: Buffer): string => data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const PAGE = (message: string): string => `<!doctype html><meta charset="utf-8"><title>Codico</title>
<body style="font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;color:#1f2328"><h1 style="font-size:1.3rem">Codico</h1><p>${message}</p></body>`;

/** Sign in to an MCP server: browser, loopback redirect, tokens saved. Resolves when signed in. */
export async function signIn(serverUrl: string, challenge: string, options: SignInOptions): Promise<void> {
    const fetchImpl = options.fetch ?? fetch;
    const endpoints = await discover(serverUrl, challenge, fetchImpl);
    const verifier = base64url(randomBytes(48));
    const state = base64url(randomBytes(24));
    let finish: (result: { code?: string; error?: string }) => void = () => undefined;
    const received = new Promise<{ code?: string; error?: string }>(resolve => { finish = resolve; });
    const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== '/callback') { response.writeHead(404).end(); return; }
        if (url.searchParams.get('state') !== state) { response.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('This sign-in link is not the one Codico opened.')); return; }
        const error = url.searchParams.get('error');
        const code = url.searchParams.get('code');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(PAGE(code ? 'Signed in. You can close this tab and go back to the terminal.' : 'The sign-in did not finish: ' + (error ?? 'no code').replace(/[<>&]/g, '')));
        finish(code ? { code } : { error: url.searchParams.get('error_description') ?? error ?? 'no authorization code' });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
    try {
        let clientId: string;
        let clientSecret: string | undefined;
        if (!endpoints.registration) {
            throw new Error('This server does not let applications register themselves, so Codico cannot sign in to it. ' +
                'Add its token as a header instead: codico mcp add <name> <url> --header "Authorization: Bearer <token>"');
        }
        const registered = await fetchImpl(endpoints.registration, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ client_name: 'Codico CLI', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'], token_endpoint_auth_method: 'none' }),
            signal: AbortSignal.timeout(30_000),
        });
        const client = await registered.json().catch(() => ({})) as Record<string, unknown>;
        if (!registered.ok || typeof client.client_id !== 'string') { throw new Error(`The server refused to register Codico (HTTP ${registered.status})`); }
        clientId = client.client_id;
        clientSecret = typeof client.client_secret === 'string' ? client.client_secret : undefined;
        const authorize = new URL(endpoints.authorization);
        authorize.search = new URLSearchParams({
            response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
            code_challenge: base64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
            resource: endpoints.resource, ...(endpoints.scope ? { scope: endpoints.scope } : {}),
        }).toString();
        options.onUrl?.(authorize.href);
        options.open(authorize.href);
        const timeout = new Promise<never>((_, reject) => {
            // Stopped while registering: there is nothing to wait for.
            if (options.signal?.aborted) { reject(new Error('Sign-in cancelled')); return; }
            const timer = setTimeout(() => reject(new Error('No answer from the browser in time: try again.')), options.timeoutMs ?? 300_000);
            timer.unref?.();
            options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Sign-in cancelled')); }, { once: true });
        });
        const answer = await Promise.race([received, timeout]);
        if (!answer.code) { throw new Error('The sign-in did not finish: ' + (answer.error ?? 'no code').slice(0, 300)); }
        const token = await tokenRequest(endpoints.token, {
            grant_type: 'authorization_code', code: answer.code, redirect_uri: redirectUri, client_id: clientId,
            code_verifier: verifier, resource: endpoints.resource, ...(clientSecret ? { client_secret: clientSecret } : {}),
        }, fetchImpl);
        saveToken(serverUrl, {
            accessToken: token.access_token, refreshToken: token.refresh_token,
            expiresAt: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
            tokenEndpoint: endpoints.token, clientId, clientSecret, resource: endpoints.resource,
        });
    } finally {
        server.close();
        server.closeAllConnections?.();
    }
}

/**
 * Ask the server whether it wants a sign-in: its WWW-Authenticate challenge ('' when it gives none),
 * or undefined when it answers without one (no sign-in needed).
 */
export async function probeChallenge(serverUrl: string, headers: Record<string, string> = {}, fetchImpl: Fetch = fetch): Promise<string | undefined> {
    const response = await fetchImpl(serverUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codico-cli', version: '1.0.0' } } }),
        signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 401 ? response.headers.get('www-authenticate') ?? '' : undefined;
}

/** Open a URL in the default browser (never through a shell: the URL cannot run anything). */
export function openInBrowser(url: string, spawnImpl: typeof spawn = spawn): void {
    if (!/^https?:\/\//i.test(url)) { return; }
    const [file, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try {
        const child = spawnImpl(file as string, args as string[], { stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => undefined);
        child.unref();
    } catch { /* the URL is printed too */ }
}
