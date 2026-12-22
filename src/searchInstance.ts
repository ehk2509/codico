/**
 * The request to the person's own search instance (SearXNG at searxngUrl). It is often on this machine or
 * the local network, which fetches of web pages refuse; this one reaches only the address the person
 * configured, follows no redirect, and reads at most 1 MB of JSON.
 */
import * as http from 'node:http';
import * as https from 'node:https';

const MAX_BODY = 1024 * 1024;

export function fetchInstance(address: string, headers: Record<string, string>, timeoutMs = 15_000, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        let url: URL;
        try { url = new URL(address); } catch { reject(new Error('Not an address: ' + address)); return; }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') { reject(new Error('Not an http(s) address: ' + address)); return; }
        const get = url.protocol === 'https:' ? https.get : http.get;
        const request = get(url, { headers: { 'User-Agent': 'Codico', ...headers }, timeout: timeoutMs, signal }, response => {
            const status = response.statusCode ?? 0;
            if (status < 200 || status >= 300) { response.resume(); reject(new Error('HTTP ' + status)); return; }
            const chunks: Buffer[] = [];
            let total = 0;
            response.on('data', (chunk: Buffer) => {
                total += chunk.length;
                if (total > MAX_BODY) { response.destroy(new Error('The answer exceeds 1 MB')); return; }
                chunks.push(chunk);
            });
            response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            response.on('error', reject);
        });
        request.on('timeout', () => request.destroy(new Error('The search instance did not answer in time')));
        request.on('error', reject);
    });
}
