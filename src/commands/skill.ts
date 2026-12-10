import { ModelMessage } from "ai";
import { CommandHandler } from ".";
import { SkillLoader } from "../skills/loader";
import { agentLoop } from "../agent/loop";
import { cyan, gray, green, red } from "../utils/log";

export function createSkillCommands(
  skillLoader: SkillLoader,
  activeSkills: Set<string>,
): CommandHandler[] {
  return [
    (cmd, ctx) => {
      if (cmd !== "/skills") return false;
      const skills = skillLoader.list();
      if (skills.length === 0) {
        console.log(
          "\n[skills] 没有找到任何 skill。在 .skills/ 目录下创建 skill-name/SKILL.md 即可。\n",
        );
        return true;
      }
      console.log(cyan(`\n[skills] 共 ${skills.length} 个可用：`));
      for (const s of skills) {
        const active = activeSkills.has(s.name) ? "✓ 已激活" : "";
        console.log(cyan(`   /${s.name} - ${s.description}${active}`));
        if (s.whenToUse) console.log(gray(`      适用场景：${s.whenToUse}`));
      }
      console.log("");
      return true;
    },
    (cmd, ctx) => {
      if (!cmd.startsWith("/")) return false;
      const parts = cmd.slice(1).split(/\s+/);
      const name = parts[0];
      const skill = skillLoader.get(name);
      if (!skill) return false;

      activeSkills.add(name);
      console.log(green(`\n[skills] 激活 ${name}, 开始执行...`));

      const args = parts.slice(1).join(" ");
      const content = args
        ? `${skill.content}\n\n用户指令：${args}`
        : skill.content;

      const userMsg: ModelMessage = { role: "user", content };
      ctx.messages.push(userMsg);
      ctx.timestamps.set(ctx.messages.length - 1, Date.now());
      ctx.sessionStore.append(userMsg);

      const currentSystem = ctx.builder.build(ctx.makePromptCtx());
      const beforeLen = ctx.messages.length;

      agentLoop(
        ctx.model,
        ctx.registry,
        ctx.messages,
        currentSystem,
        ctx.tracker,
      )
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(red(`\n[skills] 执行 ${name} 失败: ${msg}\n`));
        })
        .finally(() => {
          // 成功失败都要落盘并恢复输入提示，否则 REPL 会卡在 "You: "
          const newMessages = ctx.messages.slice(beforeLen);
          const now = Date.now();
          for (let i = beforeLen; i < ctx.messages.length; i++)
            ctx.timestamps.set(i, now);
          ctx.sessionStore.appendAll(newMessages);
          ctx.ask();
        });

      return "async";
    },
  ];
}
