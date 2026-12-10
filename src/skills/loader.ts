import fs from "node:fs";
import path from "node:path";

export interface SkillDefinition {
  name: string;
  description: string;
  whenToUse?: string;
  content: string;
  dirPath: string;
}

const SKILLS_DIR = ".skills";
const SKILL_FILE = "SKILL.md";

export class SkillLoader {
  private readonly baseDir: string;
  private skills = new Map<string, SkillDefinition>();

  constructor(baseDir = ".") {
    this.baseDir = baseDir;
  }

  private get skillsDir(): string {
    return path.join(this.baseDir, SKILLS_DIR);
  }

  load(): SkillDefinition[] {
    this.skills.clear();
    if (!fs.existsSync(this.skillsDir)) return [];

    const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(this.skillsDir, entry.name, SKILL_FILE);
      if (!fs.existsSync(skillFile)) continue;

      const raw = fs.readFileSync(skillFile, "utf-8");
      const parsed = this.parseFrontmatter(raw);
      if (!parsed) continue;

      const skill: SkillDefinition = {
        name: entry.name,
        description: parsed.description,
        whenToUse: parsed.whenToUse,
        content: parsed.content,
        dirPath: path.join(this.skillsDir, entry.name),
      };
      this.skills.set(skill.name, skill);
    }

    return this.list();
  }

  list(): SkillDefinition[] {
    return Array.from(this.skills.values());
  }

  get(name: string): SkillDefinition | undefined {
    return this.skills.get(name);
  }

  buildPromptSection(activeSkills: Set<string>): string | null {
    if (this.skills.size === 0) return null;

    const lines: string[] = [];

    const available = this.list()
      .filter((s) => !activeSkills.has(s.name))
      .map((s) => {
        const hint = s.whenToUse ? ` (适用场景: ${s.whenToUse})` : "";
        return `  /${s.name} — ${s.description}${hint}`;
      });

    if (available.length > 0) {
      lines.push(
        "可用的 Skills（用户输入 /<skill-name> 即可激活，例如 /code-review）：",
      );
      lines.push(...available);
    }

    // 已激活 Skill 的正文已经作为用户消息写进对话历史，这里只提示状态，
    // 避免同一段内容既在 System Prompt 又在历史消息里各算一次 token。
    const active = this.list().filter((s) => activeSkills.has(s.name));
    if (active.length > 0) {
      lines.push(
        `已激活的 Skill：${active.map((s) => `/${s.name}`).join("、")}（正文已在本轮对话历史中，按其中要求执行）`,
      );
    }

    return lines.length > 0 ? lines.join("\n") : null;
  }

  private parseFrontmatter(
    raw: string,
  ): { description: string; whenToUse?: string; content: string } | null {
    const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!match) return { description: "", content: raw };

    const meta: Record<string, string> = {};
    for (const line of match[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        let value = line.slice(idx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        meta[key] = value;
      }
    }

    return {
      description: meta.description || "",
      whenToUse: meta.when_to_use || undefined,
      content: match[2].trim(),
    };
  }
}
