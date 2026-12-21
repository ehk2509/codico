/**
 * Desktop notifications (codico config set notify true): when a long task ends, an approval waits or a
 * command runs long. Terminals that show notifications themselves get an escape sequence; otherwise the
 * system's own notifier runs in the background (a Windows toast, macOS Notification Center,
 * notify-send on Linux). Nothing waits for it, and a failure is silent.
 */
import { spawn } from 'node:child_process';

export interface Notification {
    /** A terminal escape sequence that shows the notification (written to the terminal). */
    sequence?: string;
    /** Or a program to start, with its arguments. */
    command?: { file: string; args: string[] };
}

/** One line of plain text: no control characters, no field separators of the escape sequences. */
const clean = (text: string, max: number): string =>
    text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const xml = (text: string): string => text.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

/** How to show a notification here: the terminal's own way, or the system's. */
export function notificationFor(title: string, body: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Notification {
    const t = clean(title, 80);
    const b = clean(body, 200);
    const program = env.TERM_PROGRAM ?? '';
    if (program === 'iTerm.app') { return { sequence: `\x1b]9;${t}: ${b}\x07` }; }
    if (program === 'WezTerm' || program === 'ghostty') { return { sequence: `\x1b]777;notify;${t.replace(/;/g, ',')};${b.replace(/;/g, ',')}\x07` }; }
    if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') { return { sequence: `\x1b]99;;${t}: ${b}\x1b\\` }; }
    if (platform === 'win32') {
        // A toast through PowerShell's own app id: no module to install. The script goes encoded, so no quoting can break it.
        const script = [
            '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
            '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
            '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
            `$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${xml(t).replace(/'/g, "''")}</text><text>${xml(b).replace(/'/g, "''")}</text></binding></visual></toast>')`,
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
        ].join('\n');
        return { command: { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] } };
    }
    if (platform === 'darwin') {
        const quoted = (text: string): string => '"' + text.replace(/["\\]/g, '\\$&') + '"';
        return { command: { file: 'osascript', args: ['-e', `display notification ${quoted(b)} with title ${quoted(t)}`] } };
    }
    return { command: { file: 'notify-send', args: ['--app-name=Codico', t, b] } };
}

/** Show a notification; `write` sends an escape sequence to the terminal. Never throws, never waits. */
export function showNotification(title: string, body: string, write: (sequence: string) => void): void {
    try {
        const notification = notificationFor(title, body);
        if (notification.sequence) { write(notification.sequence); return; }
        if (!notification.command) { return; }
        const child = spawn(notification.command.file, notification.command.args, { stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => undefined);
        child.unref();
    } catch { /* a notification is a convenience */ }
}
