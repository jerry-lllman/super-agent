import { ModelMessage } from "ai";
import { CommandHandler } from ".";
import { agentLoop } from "../agent/loop";

const DREAM_PROMPT = [
  "请对记忆库做一次完整的整理（dream），按以下四个阶段执行：",
  "",
  "**阶段 1：定位** - 用 memory lint 扫描全库（lint 结果已包含内容预览和问题清单，不需要再逐条 read）。",
  "**阶段 2：整理** - 根据 lint 报告直接操作：",
  " - 路径过期且长期未用的，直接 memory delete（传 filename）删掉",
  " - 同名重复的，先单独 save 合并后的版本（以 name 为唯一键覆盖，type 不同的旧同名文件会自动移入回收站），等拿到返回的 filename 后，再 delete 其余多余文件；save 返回的文件不能 delete，save 与 delete 不要放在同一步并行调用",
  " - 内容仍然有效但描述不准确的，用 memory save 覆盖更新",
  "**阶段 3：报告** - 用一段文字总结这次整理了什么。",
  "",
  "注意：memory 的 read 和 delete 都需要传 filename 参数（如 project_deploy-process.md），不是 name。lint 报告里已经有 filename 了，直接用。",
].join("\n");

export const dreamCommands: CommandHandler[] = [
  (cmd, ctx) => {
    if (cmd !== "/dream" && cmd !== "dream") return false;
    console.log("\n[dream] 开始记忆整理...");

    const userMsg: ModelMessage = { role: "user", content: DREAM_PROMPT };
    ctx.messages.push(userMsg);
    ctx.timestamps.set(ctx.messages.length - 1, Date.now());
    ctx.sessionStore.append(userMsg);

    const currentSystem = ctx.builder.build(ctx.makePromptCtx());
    const beforeLen = ctx.messages.length;
    const namesBefore = new Set(ctx.memoryStore!.list().map((e) => e.name));

    agentLoop(
      ctx.model,
      ctx.registry,
      ctx.messages,
      currentSystem,
      ctx.tracker,
    ).then(() => {
      const newMessages = ctx.messages.slice(beforeLen);
      const now = Date.now();
      for (let i = beforeLen; i < ctx.messages.length; i++)
        ctx.timestamps.set(i, now);
      ctx.sessionStore.appendAll(newMessages);
      const namesAfter = new Set(ctx.memoryStore!.list().map((e) => e.name));
      const lost = [...namesBefore].filter((n) => !namesAfter.has(n));
      if (lost.length > 0) {
        console.log(
          `   [dream 警告] 以下记忆整理后已不存在：${lost.join("、")}（可在 .memory/.trash/ 中找回）`,
        );
      }
      console.log(`   [dream 完成]\n`);
      ctx.ask();
    });

    return "async";
  },
];
