/** Optional browser automation for Codico CLI via the installed Chromium/Playwright runtime. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium, Browser, Page } from 'playwright-core';
import { wrapUntrusted } from '../untrustedContent';
import { assertBrowserRequestAllowed } from '../browserNetworkPolicy';
import type { ToolCall } from '../toolParser';
import type { CliApproval } from './nodeWorkspace';

export class CliBrowser {
    private browser?: Browser;
    private page?: Page;
    /** `folder`: the project, where the looks of pages are saved (.codico/visual). */
    constructor(private readonly approve: CliApproval, private readonly executablePath?: string,
        private readonly allowPrivateNetwork = false, private readonly folder = process.cwd()) {}

    private async getPage(): Promise<Page> {
        if (!this.browser) {
            this.browser = await chromium.launch({
                headless: true,
                ...(this.executablePath ? { executablePath: this.executablePath } : {}),
            });
        }
        if (!this.page || this.page.isClosed()) {
            const context=await this.browser.newContext({acceptDownloads:false});
            await context.route('**/*',async route=>{
                try {
                    await assertBrowserRequestAllowed(route.request().url(),this.allowPrivateNetwork);
                    await route.continue();
                } catch {
                    await route.abort();
                }
            });
            this.page=await context.newPage();
        }
        return this.page;
    }

    async execute(tool: ToolCall, signal: AbortSignal): Promise<string> {
        if (signal.aborted) { return 'Stopped'; }
        if (tool.type === 'browser_close') {
            await this.close(); return 'Browser closed';
        }
        if (tool.type === 'browser_navigate') {
            const target = new URL(tool.url);
            try {
                await assertBrowserRequestAllowed(target.href,this.allowPrivateNetwork);
            } catch {
                return 'Denied: unsupported, credential-bearing or private-network URL';
            }
            if (!await this.approve('command','Navigate browser to '+target.href)) { return 'Denied: browser navigation not approved'; }
            const page = await this.getPage();
            await page.goto(target.href,{waitUntil:'domcontentloaded',timeout:30_000});
            return wrapUntrusted('browser '+page.url(),(await page.locator('body').innerText({timeout:10_000})).slice(0,10000));
        }
        const page=await this.getPage();
        if (tool.type === 'browser_click') {
            if (!await this.approve('command','Click browser selector '+tool.selector)) { return 'Denied: browser click not approved'; }
            await page.locator(tool.selector).first().click({timeout:10_000});
            return 'Clicked '+tool.selector;
        }
        if (tool.type === 'browser_type') {
            if (!await this.approve('command','Type text into browser selector '+tool.selector)) { return 'Denied: browser typing not approved'; }
            await page.locator(tool.selector).first().fill(tool.text,{timeout:10_000});
            if (tool.submit) { await page.locator(tool.selector).first().press('Enter'); }
            return 'Typed into '+tool.selector;
        }
        if (tool.type === 'browser_get_text') {
            const text=await (tool.selector ? page.locator(tool.selector).first() : page.locator('body')).innerText({timeout:10_000});
            return wrapUntrusted('browser '+page.url(),text.slice(0,12000));
        }
        if (tool.type === 'browser_screenshot') {
            const dir=path.join(os.tmpdir(),'codico-browser');
            fs.mkdirSync(dir,{recursive:true,mode:0o700});
            if (tool.baseline) { return this.compare(page, tool.baseline, !!tool.update, tool.selector, dir); }
            const file=path.join(dir,randomUUID()+'.png');
            await (tool.selector ? page.locator(tool.selector).first().screenshot({path:file,timeout:15_000}) : page.screenshot({path:file,fullPage:false,timeout:15_000}));
            return 'Screenshot saved: '+file+' (visual interpretation is not supported by the text-only CLI: give it a baseline name to compare it with a saved look)';
        }
        return 'Browser tool unsupported';
    }

    /**
     * The page (or one element of it) compared with its look saved under `name`: saved the first time or
     * with `update`; otherwise how much differs, in which areas, and around which elements.
     */
    private async compare(page: Page, name: string, update: boolean, selector: string | undefined, dir: string): Promise<string> {
        const shot = selector ? await page.locator(selector).first().screenshot({ timeout: 15_000 }) : await page.screenshot({ fullPage: true, timeout: 15_000 });
        const size = pngSize(shot);
        const folder = path.join(this.folder, '.codico', 'visual');
        const saved = path.join(folder, name + '.png');
        const shown = path.relative(this.folder, saved).split(path.sep).join('/');
        if (update || !fs.existsSync(saved)) {
            if (!await this.approve('write', `${update ? 'Replace' : 'Save'} the look of ${page.url()} as the baseline ${shown} (${size.width}×${size.height})`)) { return 'Denied: the baseline was not saved'; }
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(saved, shot);
            return `${update ? 'Replaced' : 'Saved'} the baseline ${name}: ${shown} (${size.width}×${size.height}). Compare the page with it later: browser_screenshot with baseline "${name}".`;
        }
        const before = fs.readFileSync(saved);
        // Chromium compares them, in a page of its own: no image library is needed.
        const scratch = await this.browser!.newPage();
        let result: Comparison;
        try { result = await scratch.evaluate(comparePixels, { a: 'data:image/png;base64,' + before.toString('base64'), b: 'data:image/png;base64,' + shot.toString('base64'), threshold: 24, cell: 32 }); }
        finally { await scratch.close(); }
        const now = path.join(dir, `${name}.png`);
        const marked = path.join(dir, `${name}.diff.png`);
        fs.writeFileSync(now, shot);
        fs.writeFileSync(marked, Buffer.from(result.diff, 'base64'));
        const total = result.width * result.height;
        const share = total ? result.differ / total : 0;
        const sizes = result.before[0] === result.after[0] && result.before[1] === result.after[1] ? `The page is ${result.after[0]}×${result.after[1]}, as in the baseline.`
            : `The page is ${result.after[0]}×${result.after[1]} now, ${result.before[0]}×${result.before[1]} in the baseline.`;
        if (!result.differ) { return `Compared with the baseline ${name} (${shown}): no pixel differs. ${sizes}`; }
        // What is in each changed area, as the page shows it now (the areas are in the page's coordinates).
        const around = selector ? [] : await page.evaluate(describeAreas, result.areas.slice(0, 5)).catch(() => [] as string[]);
        const areas = result.areas.slice(0, 5).map((area, i) => `- x ${area[0]}–${area[2]}, y ${area[1]}–${area[3]}${around[i] ? `, around ${around[i]}` : ''}`);
        const percent = share < 0.0001 ? '<0.01' : (share * 100).toFixed(2);
        return [
            `Compared with the baseline ${name} (${shown}): ${percent}% of the ${selector ? 'element' : 'page'} differs (${result.differ.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} pixels), in ${result.areas.length} area${result.areas.length === 1 ? '' : 's'}:`,
            ...areas,
            ...(result.areas.length > 5 ? [`- and ${result.areas.length - 5} more`] : []),
            sizes,
            share < 0.001 ? 'So small a difference is likely the rendering of text or images, not a change.' : '',
            `Differences are marked in red in ${marked}; the page as it is now: ${now}. If the change is intended, save it as the baseline: browser_screenshot with baseline "${name}" and update true.`,
        ].filter(Boolean).join('\n');
    }

    async close(): Promise<void> {
        await this.browser?.close(); this.browser=undefined; this.page=undefined;
    }
}

/** A PNG's width and height, from its header. */
export function pngSize(png: Buffer): { width: number; height: number } {
    return png.length >= 24 && png.toString('latin1', 12, 16) === 'IHDR' ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : { width: 0, height: 0 };
}

interface Comparison { width: number; height: number; before: [number, number]; after: [number, number]; differ: number; areas: [number, number, number, number][]; diff: string }

/**
 * Runs in Chromium: two PNGs drawn on canvases and compared pixel by pixel (a channel that moved more than
 * `threshold` of 255 is a difference). The differences, gathered by cells of `cell` pixels into areas, the
 * largest first; and an image of the page with them in red.
 */
async function comparePixels({ a, b, threshold, cell }: { a: string; b: string; threshold: number; cell: number }): Promise<Comparison> {
    // The page's own objects (this runs in Chromium, which has them; Node's types do not).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = globalThis as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Picture = any;
    const load = (src: string): Promise<Picture> => new Promise((resolve, reject) => { const image = new page.Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('not an image')); image.src = src; });
    const [first, second] = await Promise.all([load(a), load(b)]);
    const width = Math.max(first.width, second.width);
    const height = Math.max(first.height, second.height);
    const pixels = (image: Picture): Uint8ClampedArray => {
        const canvas = new page.OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, width, height).data;
    };
    const p1 = pixels(first);
    const p2 = pixels(second);
    const out = new page.OffscreenCanvas(width, height);
    const context = out.getContext('2d');
    const image = context.createImageData(width, height);
    const columns = Math.ceil(width / cell);
    const changed = new Set<number>();
    let differ = 0;
    for (let i = 0; i < p1.length; i += 4) {
        const delta = Math.max(Math.abs(p1[i] - p2[i]), Math.abs(p1[i + 1] - p2[i + 1]), Math.abs(p1[i + 2] - p2[i + 2]), Math.abs(p1[i + 3] - p2[i + 3]));
        if (delta > threshold) {
            differ++;
            const pixel = i / 4;
            changed.add(Math.floor((pixel / width) / cell) * columns + Math.floor((pixel % width) / cell));
            image.data[i] = 255; image.data[i + 1] = 0; image.data[i + 2] = 64; image.data[i + 3] = 255;
        } else {
            // The page as it is now, faded, so that the red stands out.
            const grey = (p2[i] * 0.3 + p2[i + 1] * 0.59 + p2[i + 2] * 0.11) * 0.35 + 166;
            image.data[i] = grey; image.data[i + 1] = grey; image.data[i + 2] = grey; image.data[i + 3] = 255;
        }
    }
    context.putImageData(image, 0, 0);
    // Cells that touch make one area.
    const areas: [number, number, number, number][] = [];
    const seen = new Set<number>();
    for (const start of changed) {
        if (seen.has(start)) { continue; }
        let box: [number, number, number, number] = [Infinity, Infinity, -1, -1];
        let count = 0;
        const queue = [start];
        seen.add(start);
        while (queue.length) {
            const at = queue.pop()!;
            count++;
            const x = at % columns, y = Math.floor(at / columns);
            box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
                const nx = x + dx, ny = y + dy;
                const next = ny * columns + nx;
                if (nx >= 0 && nx < columns && ny >= 0 && changed.has(next) && !seen.has(next)) { seen.add(next); queue.push(next); }
            }
        }
        areas.push([box[0] * cell, box[1] * cell, Math.min(width, (box[2] + 1) * cell) - 1, Math.min(height, (box[3] + 1) * cell) - 1, count] as unknown as [number, number, number, number]);
    }
    areas.sort((x, y) => ((y as unknown as number[])[4] - (x as unknown as number[])[4]));
    const blob = await out.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) { binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); }
    return { width, height, before: [first.width, first.height], after: [second.width, second.height], differ, areas: areas.map(area => [area[0], area[1], area[2], area[3]]), diff: page.btoa(binary) };
}

/** Runs in the page: what is at the middle of each area, as a few words (the page is scrolled there and back). */
function describeAreas(areas: [number, number, number, number][]): string[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const window = globalThis as any;
    const document = window.document;
    const scroll = [window.scrollX, window.scrollY];
    const found = areas.map(([x1, y1, x2, y2]) => {
        const x = (x1 + x2) / 2, y = (y1 + y2) / 2;
        window.scrollTo(Math.max(0, x - window.innerWidth / 2), Math.max(0, y - window.innerHeight / 2));
        const element = document.elementFromPoint(x - window.scrollX, y - window.scrollY);
        if (!element || element === document.documentElement || element === document.body) { return ''; }
        const text = String(element.innerText ?? element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const label = element.getAttribute('aria-label') ?? element.getAttribute('alt') ?? '';
        return `<${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}>${text ? ` "${text}"` : label ? ` (${label.slice(0, 60)})` : ''}`;
    });
    window.scrollTo(scroll[0], scroll[1]);
    return found;
}
