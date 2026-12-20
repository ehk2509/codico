/** Project instructions and custom agent/skill files without a VS Code dependency. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { globToRegex } from '../ignorePattern';
import {
    collectUserExtensions, parseAgentFile, parseSkillFile, skillsPromptSection,
    parseUserAgentMention, expandSkillCommand, userAgentPrefix, UserExtensions
} from '../userExtensions';
import { memoryPromptSection } from '../projectMemory';

const MAX_SOURCE = 24_000;

function regularFile(root: string, relative: string): string | undefined {
    const file = path.join(root, relative);
    try {
        // Reject every symlink component, not just the final file.
        let current = root;
        for (const segment of relative.split('/').filter(Boolean)) {
            current = path.join(current, segment);
            if (fs.lstatSync(current).isSymbolicLink()) { return undefined; }
        }
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_SOURCE) { return undefined; }
        return fs.readFileSync(file, 'utf8');
    } catch { return undefined; }
}

/** Codico's folder in the user's home (follows CODICO_CONFIG, like the rest of the user settings). */
export function codicoHome(): string {
    return path.dirname(process.env.CODICO_CONFIG || path.join(os.homedir(), '.codico', 'config.json'));
}

/** Instruction files other AI coding tools keep in a project; read as project instructions too. */
const OTHER_RULE_FILES = ['.cursorrules', '.windsurfrules', '.github/copilot-instructions.md'];

export interface Rule { name: string; text: string; /** Globs: the rule applies once the conversation touches a matching file. */ paths?: RegExp[] }

/** A rule file: markdown, with optional front matter `paths:` (a list of globs) that makes it conditional. */
export function parseRule(name: string, content: string): Rule {
    const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
    if (!front) { return { name, text: content.trim() }; }
    const text = content.slice(front[0].length).trim();
    const inline = /^paths:\s*\[(.*)\]\s*$/m.exec(front[1]);
    const listed = /^paths:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/m.exec(front[1]);
    const globs = inline ? inline[1].split(',') : listed ? listed[1].split(/\r?\n/).map(line => line.replace(/^\s*-\s*/, '')) : undefined;
    if (!globs) { return { name, text }; }
    const cleaned = globs.map(g => g.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    return { name, text, paths: cleaned.map(glob => globToRegex(glob.includes('/') ? glob : '**/' + glob)) };
}

function readRules(root: string, relativeDir: string, label: string): Rule[] {
    let names: string[] = [];
    try {
        const dir = path.join(root, relativeDir);
        if (fs.lstatSync(dir).isDirectory()) { names = fs.readdirSync(dir).filter(n => n.endsWith('.md')).sort().slice(0, 50); }
    } catch { return []; }
    const rules: Rule[] = [];
    for (const name of names) {
        const content = regularFile(root, relativeDir + '/' + name);
        if (content?.trim()) { rules.push(parseRule(`${label}/${name}`, content)); }
    }
    return rules;
}

export class ProjectContext {
    readonly workspace: string;
    readonly extensions: UserExtensions;
    readonly preamble: string;
    /** Rules that apply only to some files; the preamble includes those whose files were touched. */
    readonly conditionalRules: number;

    /** `touched`: workspace-relative paths the conversation has read, written or mentioned. */
    constructor(workspace: string, touched: readonly string[] = []) {
        this.workspace = fs.realpathSync(workspace);
        const agents: ReturnType<typeof parseAgentFile>[] = [];
        const skills: ReturnType<typeof parseSkillFile>[] = [];
        const agentDir = path.join(this.workspace, '.codico', 'agents');
        const skillDir = path.join(this.workspace, '.codico', 'skills');
        const filenames = (dir: string): string[] => {
            try {
                if (!fs.lstatSync(dir).isDirectory()) { return []; }
                return fs.readdirSync(dir).slice(0, 100);
            } catch { return []; }
        };
        for (const name of filenames(agentDir).filter(x => x.endsWith('.md'))) {
            const relative = '.codico/agents/' + name;
            const content = regularFile(this.workspace, relative);
            if (content !== undefined) { agents.push(parseAgentFile(relative, name, content)); }
        }
        for (const name of filenames(skillDir)) {
            const fileName = name.endsWith('.md') ? name : name + '/SKILL.md';
            const relative = '.codico/skills/' + fileName;
            const content = regularFile(this.workspace, relative);
            if (content !== undefined) { skills.push(parseSkillFile(relative, name, content)); }
        }
        // Skills installed for every project (codico skill add --global); a project skill of the same name wins.
        const home = codicoHome();
        for (const name of filenames(path.join(home, 'skills'))) {
            if (skills.some(skill => 'name' in skill && skill.name === name.replace(/\.md$/, ''))) { continue; }
            const fileName = name.endsWith('.md') ? name : name + '/SKILL.md';
            const content = regularFile(home, 'skills/' + fileName);
            if (content !== undefined) { skills.push(parseSkillFile('~/.codico/skills/' + fileName, name, content)); }
        }
        this.extensions = collectUserExtensions(agents, skills);
        const sections: string[] = [];
        const globalAgents = regularFile(home, 'AGENTS.md');
        if (globalAgents?.trim()) { sections.push('[Your instructions for every project: ~/.codico/AGENTS.md]\n' + globalAgents); }
        for (const name of ['AGENTS.md', '.codico/instructions.md', ...OTHER_RULE_FILES]) {
            const text = regularFile(this.workspace, name);
            if (text?.trim()) { sections.push('[Project instructions: ' + name + ']\n' + text); }
        }
        // Rule files: global ones first, so the project's own rules come later and win a conflict.
        const rules = [...readRules(home, 'rules', '~/.codico/rules'), ...readRules(this.workspace, '.codico/rules', '.codico/rules')];
        const files = touched.map(file => file.replace(/\\/g, '/').replace(/^\.\//, ''));
        this.conditionalRules = rules.filter(rule => rule.paths).length;
        for (const rule of rules) {
            const applies = !rule.paths || files.some(file => rule.paths!.some(glob => glob.test(file)));
            if (applies && rule.text) {
                sections.push(`[${rule.paths ? 'Rule for the files being worked on' : 'Rule'}: ${rule.name}]\n${rule.text}`);
            }
        }
        const memory = regularFile(this.workspace, '.codico/memory.md');
        if (memory) { sections.push(memoryPromptSection(memory)); }
        const catalog = skillsPromptSection(this.extensions.skills);
        if (catalog) { sections.push(catalog); }
        this.preamble = sections.join('\n\n').slice(0, 50_000);
    }

    expand(request: string): string {
        const mentioned = parseUserAgentMention(request, this.extensions.agents);
        const input = mentioned ? mentioned.strippedText : request;
        const skill = expandSkillCommand(input, this.extensions.skills);
        const prompt = skill ? skill.text : input;
        return mentioned ? userAgentPrefix(mentioned.agent) + '\n\n[User request]\n' + prompt : prompt;
    }
}
