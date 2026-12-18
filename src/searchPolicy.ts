export const DEFAULT_MAX_FILES = 5000;
/** A file larger than this is generated, minified or data: not worth indexing. */
export const MAX_FILE_BYTES = 200_000;
/** Text indexed in total; the index takes roughly two to three times this in memory. */
export const MAX_TOTAL_CHARS = 30_000_000;
export const READ_CONCURRENCY = 24;
export const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'dist', '.next', '__pycache__', '.venv', 'venv', 'build', 'coverage', '.nyc_output', '.cache', '.turbo', '.svelte-kit', 'target', 'vendor']);
export const SKIP_FILE_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|map|lock|bin|exe|dll|so|dylib|zip|tar|gz|7z|rar|pdf|docx?|xlsx?|mp[34]|avi|mov|mkv|pyc|pyo|min\.js|min\.css|snap|vsix)$|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|(?:^|\/)\.(?:env(?:\.[^/]*)?|npmrc|netrc|pypirc|codicoignore|copilotignore|gitignore|gitattributes)$|\.(?:pem|key|p12|pfx|keystore|jks)$|(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)[^/]*$/i;

/**
 * The folder prefix files must start with, from the `path` a model gave. "." and "./" mean the whole
 * project (they used to become the prefix "." and match no file, so a search reported zero results
 * for symbols that exist). A name without an extension is a folder: "src" must not match "src2/a.ts".
 */
export function searchPathPrefix(raw: string): string {
    let prefix = raw.trim().replace(/\\/g, '/').replace(/\*+.*$/, '');
    prefix = prefix.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (prefix === '.' || prefix === '') { return ''; }
    if (prefix.endsWith('/')) { return prefix; }
    const last = prefix.slice(prefix.lastIndexOf('/') + 1);
    return last.includes('.') ? prefix : `${prefix}/`;
}
