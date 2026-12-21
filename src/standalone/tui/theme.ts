/**
 * Colour themes. Codico's own keeps the terminal's palette (red, green, yellow…) and adds its accent; the
 * others set every colour, chosen to be readable on their background. A theme only changes colours: what
 * they mean (green: added or fine, red: removed or failed, yellow: look here) stays.
 */

export type ThemeColor = 'accent' | 'red' | 'green' | 'yellow' | 'cyan' | 'magenta' | 'gray';

export interface Theme {
    id: string;
    label: string;
    hint: string;
    background: 'dark' | 'light';
    /** Colours as #rrggbb; one left out is the terminal's own. */
    colors: Partial<Record<ThemeColor, string>>;
    /** From left to right in the name on the welcome screen. */
    name?: [string, string, string];
    /** No colours at all: bold and dim only. */
    plain?: boolean;
}

export const THEMES: Theme[] = [
    { id: 'codico', label: 'Codico', hint: 'your terminal\'s colours with a blue accent · dark backgrounds', background: 'dark',
        colors: { accent: '#6ea8fe' }, name: ['#38d6ff', '#5b8cff', '#b36bff'] },
    { id: 'light', label: 'Light', hint: 'for white and light backgrounds', background: 'light',
        colors: { accent: '#0550ae', red: '#b01e28', green: '#116329', yellow: '#7d4e00', cyan: '#0b6470', magenta: '#6639ba', gray: '#57606a' }, name: ['#0b6470', '#0550ae', '#6639ba'] },
    { id: 'contrast', label: 'High contrast', hint: 'brighter text, on dark backgrounds', background: 'dark',
        colors: { accent: '#8cc8ff', red: '#ffa8a5', green: '#8af0a0', yellow: '#ffe066', cyan: '#8be9fd', magenta: '#e2c0ff', gray: '#c9d1d9' }, name: ['#8be9fd', '#8cc8ff', '#e2c0ff'] },
    { id: 'colorblind', label: 'Colour-blind friendly', hint: 'added is blue and removed is orange, instead of green and red', background: 'dark',
        colors: { accent: '#d0b3ff', red: '#ff9d5c', green: '#6cb6ff', yellow: '#f2cc60', cyan: '#76e3ea', magenta: '#e2c0ff', gray: '#a0a8b2' }, name: ['#6cb6ff', '#d0b3ff', '#ff9d5c'] },
    { id: 'amber', label: 'Amber', hint: 'a warm accent · dark backgrounds', background: 'dark',
        colors: { accent: '#ffc14d', yellow: '#ff9f43' }, name: ['#ffe08a', '#ffc14d', '#ff8a3d'] },
    { id: 'violet', label: 'Violet', hint: 'a violet accent · dark backgrounds', background: 'dark',
        colors: { accent: '#c0a6ff' }, name: ['#8ab4ff', '#c0a6ff', '#ff9ad5'] },
    { id: 'plain', label: 'Plain', hint: 'no colours: bold and dim only', background: 'dark', colors: {}, plain: true },
];

let active: Theme = THEMES[0];
/** The person's own accent (codico config set accent), over the theme's. */
let ownAccent: string | undefined;

export function currentTheme(): Theme { return active; }
export function themeById(id: string | undefined): Theme | undefined { return THEMES.find(theme => theme.id === id); }
export function setTheme(theme: Theme): void { active = theme; }
export function setAccent(accent: string | undefined): void { ownAccent = accent; }

/** The colour as the theme has it; undefined: the terminal's own. */
export function themeColor(color: ThemeColor): string | undefined {
    return color === 'accent' && ownAccent && !active.plain ? ownAccent : active.colors[color];
}

const channel = (value: number): number => { const v = value / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
export function rgb(hex: string): [number, number, number] {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16 & 255, n >> 8 & 255, n & 255];
}
const luminance = (color: [number, number, number]): number => 0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2]);

/** How well two colours can be told apart, from 1 (not at all) to 21 (black on white). Text needs 4.5. */
export function contrast(a: string, b: string): number {
    const [light, dark] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x);
    return (light + 0.05) / (dark + 0.05);
}

/** Whether a terminal background is light, from its answer to the question for it (rgb:ffff/ffff/ffff). */
export function backgroundFrom(answer: string): 'light' | 'dark' | undefined {
    const parts = /rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(answer);
    if (!parts) { return undefined; }
    const [r, g, b] = parts.slice(1, 4).map(part => Math.round(parseInt(part, 16) / (16 ** part.length - 1) * 255));
    return luminance([r, g, b]) > 0.35 ? 'light' : 'dark';
}

/** The background some terminals name in COLORFGBG ("15;0": white on black). */
export function backgroundFromEnv(value: string | undefined): 'light' | 'dark' | undefined {
    const last = /(?:^|;)(\d+)$/.exec(value ?? '')?.[1];
    if (last === undefined) { return undefined; }
    const color = Number(last);
    return color === 7 || (color >= 9 && color <= 15) ? 'light' : 'dark';
}

/** The nearest of the 256 colours older terminals have. */
export function nearest256(hex: string): number {
    const [r, g, b] = rgb(hex);
    const step = (value: number): number => value < 48 ? 0 : value < 115 ? 1 : Math.min(5, Math.floor((value - 35) / 40));
    const level = (index: number): number => index ? 55 + index * 40 : 0;
    const cube: [number, number, number] = [step(r), step(g), step(b)];
    const gray = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
    const far = (x: number, y: number, z: number): number => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
    const grayLevel = 8 + gray * 10;
    return far(level(cube[0]), level(cube[1]), level(cube[2])) <= far(grayLevel, grayLevel, grayLevel) ? 16 + 36 * cube[0] + 6 * cube[1] + cube[2] : 232 + gray;
}
