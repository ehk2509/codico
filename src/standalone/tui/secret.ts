/** Read a line without showing it (an API key): each character is drawn as a dot. */
import { Paint, displayWidth } from './ansi';

interface Key { name?: string; ctrl?: boolean; meta?: boolean }
interface KeyInput {
    on(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
    off(event: 'keypress', listener: (text: string | undefined, key: Key | undefined) => void): unknown;
}

/** The text typed or pasted; undefined on Esc, Ctrl+C or an empty line. */
export function readSecret(input: KeyInput, out: { write(text: string): unknown; columns?: number }, paint: Paint, label: string): Promise<string | undefined> {
    let value = '';
    let pasting = false;
    const room = Math.max(4, (out.columns || 80) - displayWidth(label) - 2);
    const draw = (): void => { out.write('\r\x1b[2K' + label + paint.gray('•'.repeat(Math.min(room, value.length)))); };
    return new Promise(resolve => {
        const finish = (result: string | undefined): void => {
            input.off('keypress', onKey);
            out.write('\n');
            resolve(result?.trim() || undefined);
        };
        const onKey = (text: string | undefined, key: Key | undefined): void => {
            const name = key?.name;
            if (name === 'paste-start' || name === 'paste-end') { pasting = name === 'paste-start'; return; }
            if (name === 'return' || name === 'enter') { if (!pasting) { finish(value); } return; }
            if (name === 'escape' || (key?.ctrl && name === 'c')) { finish(undefined); return; }
            if (name === 'backspace') { value = value.slice(0, -1); }
            else if (key?.ctrl && name === 'u') { value = ''; }
            else if (text && text >= ' ' && !key?.ctrl && !key?.meta) { value += text; }
            else { return; }
            draw();
        };
        draw();
        input.on('keypress', onKey);
    });
}
