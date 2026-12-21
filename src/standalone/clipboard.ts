/**
 * The image on the clipboard, for Ctrl+V in the chat. A terminal only passes text on, so the system is
 * asked with its own tools: osascript on macOS, PowerShell on Windows (also from WSL), wl-paste or xclip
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
