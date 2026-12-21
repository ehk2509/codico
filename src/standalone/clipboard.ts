/**
 * The clipboard: the image on it, for Ctrl+V in the chat, and text put on it (/copy). A terminal only
 * passes text on, so for an image the system is asked with its own tools: osascript on macOS, PowerShell on Windows (also from WSL), wl-paste or xclip
 * on Linux. Each writes the image to its output; nothing is stored.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';

export interface ToolResult { stdout: Buffer; ok: boolean; missing: boolean }
export type RunTool = (file: string, args: string[]) => Promise<ToolResult>;

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

const runTool: RunTool = (file, args) => new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (ok: boolean, missing = false): void => {
        if (settled) { return; }
        settled = true;
        clearTimeout(timer);
        resolve({ stdout: Buffer.concat(chunks), ok, missing });
    };
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => { child.kill(); done(false); }, TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) { child.kill(); done(false); return; }
        chunks.push(chunk);
    });
    child.on('error', error => done(false, (error as NodeJS.ErrnoException).code === 'ENOENT'));
    child.on('close', code => done(code === 0));
});

/** Starts a tool that takes the text on its input. Some stay behind to hand the clipboard out: only the start is waited for. */
export type GiveTool = (file: string, args: string[], input: string) => Promise<boolean>;
const giveTool: GiveTool = (file, args, input) => new Promise(resolve => {
    const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => { child.kill(); resolve(false); }, 5000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('exit', code => { clearTimeout(timer); resolve(code === 0); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
});

/**
 * Put text on the clipboard. Over SSH the clipboard is on the other side, so the terminal is asked to do
 * it (OSC 52, returned for the caller to write); also where there is no tool. false: neither worked out.
 */
export async function copyText(text: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, give: GiveTool = giveTool): Promise<{ sequence?: string }> {
    const sequence = `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
    if (env.SSH_CONNECTION || env.SSH_TTY) { return { sequence }; }
    // Read as UTF-8 whatever the console's code page is.
    const windows: [string, string[]] = ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())']];
    const tools: [string, string[]][] = platform === 'darwin' ? [['pbcopy', []]]
        : platform === 'win32' || inWsl(env) ? [windows]
        : [...(env.WAYLAND_DISPLAY ? [['wl-copy', []] as [string, string[]]] : []),
            ...(env.DISPLAY ? [['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]] as [string, string[]][] : [])];
    for (const [file, args] of tools) { if (await give(file, args, text)) { return {}; } }
    return { sequence };
}

/** Prints the clipboard's image as base64; prints nothing when there is none. */
const POWERSHELL = [
    'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
    '$image = [System.Windows.Forms.Clipboard]::GetImage()',
    'if ($image -ne $null) {',
    '  $stream = New-Object System.IO.MemoryStream',
    '  $image.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)',
    '  [Console]::Out.Write([Convert]::ToBase64String($stream.ToArray()))',
    '}',
].join('\n');

const isPng = (data: Buffer): boolean => data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

function inWsl(env: NodeJS.ProcessEnv): boolean {
    if (env.WSL_DISTRO_NAME) { return true; }
    try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

/** The clipboard's image as PNG, or why there is none, in words for the person. */
export async function clipboardImage(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, run: RunTool = runTool): Promise<{ png: Buffer } | { error: string }> {
    const none = { error: 'There is no image on the clipboard' };
    const found = (png: Buffer): { png: Buffer } | { error: string } => isPng(png) ? { png } : none;
    if (platform === 'darwin') {
        const { stdout } = await run('osascript', ['-e', 'the clipboard as «class PNGf»']);
        const hex = /PNGf([0-9A-F]+)/i.exec(stdout.toString('latin1'))?.[1];
        return hex ? found(Buffer.from(hex, 'hex')) : none;
    }
    const windows = platform === 'win32';
    if (windows || inWsl(env)) {
        const { stdout, missing } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(POWERSHELL, 'utf16le').toString('base64')]);
        if (!missing) { return found(Buffer.from(stdout.toString('latin1').trim(), 'base64')); }
        if (windows) { return { error: 'PowerShell was not found, so the clipboard cannot be read' }; }
    }
    if (env.WAYLAND_DISPLAY) {
        const image = await run('wl-paste', ['--no-newline', '--type', 'image/png']);
        if (!image.missing) { return found(image.stdout); }
        if (!env.DISPLAY) { return { error: 'Install wl-clipboard to paste images (it has wl-paste)' }; }
    }
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) { return { error: 'No clipboard here (over SSH, attach an image file with @)' }; }
    const image = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']);
    return image.missing ? { error: `Install ${env.WAYLAND_DISPLAY ? 'wl-clipboard' : 'xclip'} to paste images` } : found(image.stdout);
}
