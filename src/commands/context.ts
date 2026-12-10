import {
  buildContextSnapshot,
  renderContextView,
  renderUsageView,
} from "../context/view";
import { estimateMessageTokens } from "../context/defense";
import { cyan, gray } from "../utils/log";
import type { CommandHandler } from "./index";

export const contextCommands: CommandHandler[] = [
  (cmd, ctx) => {
    if (cmd !== "/context" && cmd !== "context") return false;

    // builder.build 已经把 memory / skills 段落拼进 System Prompt 了，
    // 这里把这两段单独摘出来做切片，避免矩阵里重复计数。
    const SYSTEM = ctx.builder.build(ctx.makePromptCtx());
    const memoryChars = ctx.memoryStore?.buildPromptSection().length ?? 0;
    const skillsChars =
      ctx.skillLoader.buildPromptSection(ctx.activeSkills)?.length ?? 0;
    const systemPromptChars = Math.max(
      0,
      SYSTEM.length - memoryChars - skillsChars,
    );

    const snapshot = buildContextSnapshot({
      modelName: ctx.modelId,
      modelId: ctx.modelId,
      windowTokens: ctx.contextWindowTokens,
      systemPromptChars,
      toolDescriptionChars: ctx.registry
        .getActiveTools()
        .reduce(
          (a, t) =>
            a +
            t.name.length +
            (t.description?.length || 0) +
            JSON.stringify(t.parameters || {}).length,
          0,
        ),
      memoryChars,
      skillsChars,
      messages: ctx.messages,
    });
    console.log(renderContextView(snapshot));
    return true;
  },

  // /status：当前状态速览（模型 / 会话 / 工具 / Skills / 记忆 / 用量）
  (cmd, ctx) => {
    if (cmd !== "/status" && cmd !== "status") return false;

    const totals = ctx.tracker.totals();
    const activeTools = ctx.registry.getActiveTools().length;
    const deferredTools = ctx.registry.getAll().length - activeTools;
    const skills = ctx.skillLoader.list().length;
    const memories = ctx.memoryStore?.list().length ?? 0;

    console.log(
      [
        "",
        cyan("[status]"),
        `  模型       ${ctx.modelId}`,
        `  会话消息   ${ctx.messages.length} 条（~${estimateMessageTokens(ctx.messages)} tokens）`,
        `  工具       ${activeTools} 个活跃 / ${deferredTools} 个延迟`,
        `  Skills     ${skills} 个可用，${ctx.activeSkills.size} 个已激活`,
        `  记忆       ${memories} 条`,
        `  累计用量   ${totals.steps} 步 · cache 命中 ${(totals.hitRate * 100).toFixed(1)}%`,
        gray(`  上下文窗口 ${ctx.contextWindowTokens} tokens`),
        "",
      ].join("\n"),
    );
    return true;
  },

  (cmd, ctx) => {
    if (cmd !== "/usage" && cmd !== "usage") return false;
    console.log(renderUsageView(ctx.tracker));
    return true;
  },
];
