/**
 * Which commands of the CLI run in the operating system's sandbox (commandSandbox.ts holds its rules):
 * by default those nobody approved (Auto mode, always-allowed commands, agents that work without asking),
 * since nobody saw them before they ran. A command approved on its card runs as the person would run it.
 */
import * as os from 'node:os';
import { CommandSandbox, hitTheSandbox, sandboxedCommand, sandboxExplanation, sandboxPolicy, sandboxToolFor, sandboxWorks } from '../commandSandbox';

/** 'unattended': commands nobody approved; 'always': every command (none runs where there is no sandbox); 'off'. */
export type SandboxSetting = 'unattended' | 'always' | 'off';

export interface SandboxChoice {
    setting: SandboxSetting;
    /** Confined commands may reach the network (installs need it). */
    network: boolean;
    /** More folders they may write to. */
    writable?: string[];
}

export type ConfinedCommand = CommandSandbox & { confined: boolean };

/** How the next command runs in `folder`. `attended`: a person approved it on its card. */
export async function commandBox(choice: SandboxChoice, folder: string, attended: boolean): Promise<ConfinedCommand> {
    const free: ConfinedCommand = { explain: () => '', confined: false };
    if (choice.setting === 'off' || (choice.setting === 'unattended' && attended)) { return free; }
    const tool = sandboxToolFor(process.platform);
    if (!tool || !await sandboxWorks(tool, choice.network)) {
        // Without a sandbox here, an unattended command runs as before (Codico said so when it began to work alone).
        if (choice.setting !== 'always') { return free; }
        return { ...free, refusal: `Not run: every command must run in the sandbox (codico config set sandbox always), and ${await sandboxMissing(choice.network)}. Tell the user; do not look for another way to run it.` };
    }
    const policy = sandboxPolicy({ workspaceFolders: [folder], home: os.homedir(), tmp: os.tmpdir(), extraWritable: choice.writable, network: choice.network });
    return {
        confined: true,
        wrap: (shell, command) => sandboxedCommand(tool, policy, shell, command),
        explain: (output, exitCode) => exitCode !== 0 && hitTheSandbox(output) ? `\n${sandboxExplanation(policy)}` : '',
    };
}

/** Why commands cannot be confined on this computer, in a few words; undefined when they can. */
export async function sandboxMissing(network = true): Promise<string | undefined> {
    const tool = sandboxToolFor(process.platform);
    if (!tool) { return 'Windows has no sandbox Codico can use'; }
    if (await sandboxWorks(tool, network)) { return undefined; }
    if (tool === 'bubblewrap') { return 'bubblewrap is not installed or may not run here (Debian and Ubuntu: sudo apt install bubblewrap; Fedora: sudo dnf install bubblewrap)'; }
    return 'the macOS sandbox could not be started';
}
