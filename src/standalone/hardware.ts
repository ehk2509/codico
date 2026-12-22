/**
 * What this computer can run: its memory, its processor and its graphics cards with their own memory
 * (NVIDIA through nvidia-smi, AMD and Intel through Linux's sysfs, Apple's unified memory, Windows'
 * video controllers), and which local models fit it, fast on the graphics card or slower on the
 * processor. Used by codico local recommend, the first-run setup and codico doctor.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const GB = 1024 ** 3;

export interface Gpu {
    name: string;
    vendor: 'nvidia' | 'amd' | 'intel' | 'apple' | 'other';
    /** Memory of its own, in bytes (undefined: not known). */
    memory?: number;
    /** It uses the computer's memory (integrated graphics, Apple silicon). */
    shared: boolean;
}

export interface Hardware {
    platform: NodeJS.Platform;
    arch: string;
    cpu: string;
    cores: number;
    /** The computer's memory, in bytes. */
    memory: number;
    gpus: Gpu[];
}

/** How a program is run and a file read, for the tests to give their own. */
export interface Probe {
    run(file: string, args: string[], timeoutMs: number): Promise<string | undefined>;
    read(file: string): string | undefined;
    list(folder: string): string[];
}

const realProbe: Probe = {
    run: (file, args, timeoutMs) => new Promise(resolve => {
        try {
            execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : String(stdout)));
        } catch { resolve(undefined); }
    }),
    read: file => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } },
    list: folder => { try { return fs.readdirSync(folder); } catch { return []; } },
};

const VENDORS: Record<string, Gpu['vendor']> = { '0x10de': 'nvidia', '0x1002': 'amd', '0x8086': 'intel' };

/** NVIDIA cards, with their memory, where the driver's tool is installed (Linux and Windows). */
async function nvidia(probe: Probe): Promise<Gpu[]> {
    const out = await probe.run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], 4000);
    return (out ?? '').split(/\r?\n/).map(line => line.split(',').map(part => part.trim())).filter(([name, mib]) => name && Number(mib) > 0)
        .map(([name, mib]) => ({ name, vendor: 'nvidia', memory: Number(mib) * 1024 ** 2, shared: false }));
}

/** Linux: the cards the kernel knows; AMD's say how much memory they have. */
function linuxCards(probe: Probe): Gpu[] {
    const cards: Gpu[] = [];
    for (const entry of probe.list('/sys/class/drm').filter(name => /^card\d+$/.test(name))) {
        const device = path.posix.join('/sys/class/drm', entry, 'device');
        const vendor = VENDORS[probe.read(path.posix.join(device, 'vendor'))?.trim() ?? ''] ?? 'other';
        const vram = Number(probe.read(path.posix.join(device, 'mem_info_vram_total'))?.trim());
        const named = probe.read(path.posix.join(device, 'product_name'))?.trim();
        const name = named || { nvidia: 'NVIDIA graphics', amd: 'AMD graphics', intel: 'Intel graphics', apple: 'Apple graphics', other: 'Graphics' }[vendor];
        // AMD's integrated graphics have a small part of the memory set aside: they share it.
        const own = vendor === 'amd' && vram >= 2 * GB ? vram : undefined;
        cards.push({ name, vendor, memory: own, shared: vendor === 'intel' || (vendor === 'amd' && !own) });
    }
    return cards;
}

async function windowsCards(probe: Probe): Promise<Gpu[]> {
    const out = await probe.run('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress'], 8000);
    let parsed: unknown;
    try { parsed = JSON.parse(out ?? ''); } catch { return []; }
    const list = (Array.isArray(parsed) ? parsed : [parsed]) as { Name?: string; AdapterRAM?: number }[];
    return list.filter(item => item?.Name).map(item => {
        const name = item.Name!;
        const vendor: Gpu['vendor'] = /nvidia/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel/i.test(name) ? 'intel' : 'other';
        // AdapterRAM stops at 4 GB: more than that is not known from it.
        const ram = Number(item.AdapterRAM);
        const memory = ram > 0 && ram < 4 * GB - 1024 ** 2 && vendor !== 'intel' ? ram : undefined;
        return { name, vendor, memory, shared: vendor === 'intel' };
    });
}

async function macCards(probe: Probe, arch: string): Promise<Gpu[]> {
    if (arch === 'arm64') {
        const chip = (await probe.run('sysctl', ['-n', 'machdep.cpu.brand_string'], 3000))?.trim() || 'Apple silicon';
        return [{ name: chip, vendor: 'apple', shared: true }];
    }
    const out = await probe.run('system_profiler', ['SPDisplaysDataType', '-json'], 8000);
    let parsed: { SPDisplaysDataType?: { sppci_model?: string; spdisplays_vram?: string; spdisplays_vram_shared?: string }[] } = {};
    try { parsed = JSON.parse(out ?? '{}'); } catch { return []; }
    return (parsed.SPDisplaysDataType ?? []).filter(card => card.sppci_model).map(card => {
        const name = card.sppci_model!;
        const vendor: Gpu['vendor'] = /nvidia/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel/i.test(name) ? 'intel' : 'other';
        const size = /([\d.]+)\s*(GB|MB)/i.exec(card.spdisplays_vram ?? '');
        const memory = size ? Number(size[1]) * (size[2].toUpperCase() === 'GB' ? GB : 1024 ** 2) : undefined;
        return { name, vendor, memory: card.spdisplays_vram_shared ? undefined : memory, shared: !!card.spdisplays_vram_shared || vendor === 'intel' };
    });
}

/** What this computer has; nothing here takes more than a few seconds or needs anything installed. */
export async function detectHardware(probe: Probe = realProbe, platform: NodeJS.Platform = process.platform, arch: string = process.arch): Promise<Hardware> {
    const cpus = os.cpus();
    let gpus: Gpu[] = [];
    if (platform === 'darwin') { gpus = await macCards(probe, arch); }
    else {
        const fromDriver = await nvidia(probe);
        const others = platform === 'linux' ? linuxCards(probe) : platform === 'win32' ? await windowsCards(probe) : [];
        // nvidia-smi knows NVIDIA's memory; the others list the rest.
        gpus = [...fromDriver, ...others.filter(card => card.vendor !== 'nvidia' || !fromDriver.length)];
    }
    return { platform, arch, cpu: cpus[0]?.model?.replace(/\s+/g, ' ').trim() || arch, cores: cpus.length, memory: os.totalmem(), gpus };
}

export interface LocalModel {
    /** Its name in Ollama's library. */
    name: string;
    /** The download, in GB. */
    size: number;
    /** It calls tools natively (Codico's agent works better with them). */
    tools: boolean;
    /** Mixture of experts: few weights work at a time, so it is quick enough on a processor. */
    moe?: boolean;
    note: string;
}

/** Models for code, the best first (at one size, the one made for code first); sizes as Ollama downloads them (4-bit). */
export const LOCAL_MODELS: LocalModel[] = [
    { name: 'qwen3-coder:30b', size: 19, tools: true, moe: true, note: 'strong at code; quick even on a processor' },
    { name: 'qwen2.5-coder:32b', size: 20, tools: true, note: 'strong at code' },
    { name: 'devstral:24b', size: 14, tools: true, note: 'made for coding agents' },
    { name: 'gpt-oss:20b', size: 14, tools: true, moe: true, note: 'reasons well; quick even on a processor' },
    { name: 'qwen2.5-coder:14b', size: 9, tools: true, note: 'good at code' },
    { name: 'qwen3:14b', size: 9.3, tools: true, note: 'good all round; thinks before it answers' },
    { name: 'qwen2.5-coder:7b', size: 4.7, tools: true, note: 'good at code, small' },
    { name: 'qwen3:8b', size: 5.2, tools: true, note: 'good all round, small; thinks before it answers' },
    { name: 'qwen2.5-coder:3b', size: 1.9, tools: true, note: 'for small computers' },
    { name: 'qwen2.5-coder:1.5b', size: 1, tools: true, note: 'the smallest; simple tasks only' },
];

export type Fit = 'gpu' | 'cpu' | 'no';

/** The memory a model takes when it runs: its weights, and room for an 8k context. In bytes. */
export const memoryFor = (model: LocalModel): number => (model.size * 1.1 + 1.5) * GB;

/** Memory a model can use on the graphics card: its own, or most of the computer's when it shares it (Apple). */
export function graphicsMemory(hardware: Hardware): number {
    const own = Math.max(0, ...hardware.gpus.filter(gpu => !gpu.shared && gpu.memory).map(gpu => gpu.memory!));
    const unified = hardware.gpus.some(gpu => gpu.vendor === 'apple') ? hardware.memory * 0.7 : 0;
    return Math.max(own, unified);
}

/** Where a model runs here: on the graphics card (fast), on the processor (slower), or not at all. */
export function fitOf(model: LocalModel, hardware: Hardware): Fit {
    const need = memoryFor(model);
    if (need <= graphicsMemory(hardware)) { return 'gpu'; }
    // The processor uses the computer's memory; the operating system and the editor keep a quarter of it.
    return need <= hardware.memory * 0.75 ? 'cpu' : 'no';
}

export interface Recommendation { model: LocalModel; fit: Fit; best: boolean }

/**
 * The models that run here, the best first, the one to start with marked: the best that runs on the
 * graphics card; without one, a mixture of experts that fits, or the best small model (dense models over
 * 8 GB are too slow on a processor to work with).
 */
export function recommendModels(hardware: Hardware): Recommendation[] {
    const all = LOCAL_MODELS.map(model => ({ model, fit: fitOf(model, hardware), best: false }));
    const usable = all.filter(item => item.fit === 'gpu' || (item.fit === 'cpu' && (item.model.moe || item.model.size <= 8)));
    const best = usable.find(item => item.fit === 'gpu') ?? usable.find(item => item.model.moe) ?? usable[0];
    if (best) { best.best = true; }
    return all.filter(item => usable.includes(item) || item.fit === 'no');
}

/** One line on the computer, as a person reads it. */
export function describeHardware(hardware: Hardware): string {
    const gb = (bytes: number): string => `${Math.round(bytes / GB)} GB`;
    const cards = hardware.gpus.map(gpu => gpu.vendor === 'apple' ? `${gpu.name} (its memory is shared with the graphics)`
        : gpu.shared ? `${gpu.name} (shares the memory)` : `${gpu.name}${gpu.memory ? ` with ${gb(gpu.memory)}` : ''}`);
    return [`${gb(hardware.memory)} of memory`, `${hardware.cores} processor cores`, ...(cards.length ? cards : ['no graphics card found'])].join(' · ');
}
