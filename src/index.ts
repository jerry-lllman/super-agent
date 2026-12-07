import "dotenv/config";
import { type ModelMessage } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";

import { createInterface } from "node:readline";
import { ToolDefinition, ToolRegistry } from "./tools/registry";
import { allTools } from "./tools";
import { agentLoop } from "./agent/loop";
import { connectGithubMCP } from "./tools/github-mcp";
import { SessionStore } from "./session/store";
import {
  coreRules,
  deferredTools,
  PromptBuilder,
  PromptContext,
  sessionContext,
  toolGuide,
} from "./context/prompt-builder";
import { applyDefense, estimateMessageTokens } from "./context/defense";
import { UsageTracker } from "./usage/tracker";
import { buildContextSnapshot, renderContextView, renderUsageView } from "./context/view";
import { createToolSearchTool } from "./tools/tool-search";
import { CommandContext, createDispatcher } from "./commands";
import { contextCommands } from "./commands/context";
import { MemoryStore } from "./memory/store";
import { createMemoryTool } from "./tools/memory-tools";
import { memoryCommands } from "./commands/memory";

const CONTEXT_WINDOW = 200_000;

const MODEL_ID = "deepseek-v4.1-flash";

const llm = createDeepSeek({
  baseURL: process.env.SUPER_AI_API_BASE_URL,
  apiKey: process.env.SUPER_AI_API_KEY,
});

const model = llm(MODEL_ID);

const registry = new ToolRegistry();
registry.register(...allTools);
registry.register(createToolSearchTool(registry));

// ── Memory ────────────────────────────────
const memoryStore = new MemoryStore(".");
memoryStore.init();
registry.register(createMemoryTool(memoryStore));

const dispath = createDispatcher([
  ...contextCommands,
  ...memoryCommands,
])

// 启动 Agent：注册工具、构造系统提示、初始化命令行交互循环。
async function main() {
  await connectGithubMCP(registry);

  console.log(`已注册 ${registry.getAll().length} 个工具：`);
  for (const tool of registry.getAll()) {
    const isMCP = tool.name.startsWith("mcp__");
    const flags = [
      isMCP ? "MCP" : "内置",
      tool.isConcurrencySafe ? "并发安全" : "非并发安全",
      tool.isReadOnly ? "只读" : "可写",
    ].join(", ");
    console.log(`- ${tool.name}: ${tool.description} [${flags}]`);
  }

  const allCount = registry.getAll().length;
  const activeTools = registry.getActiveTools();
  const estimate = registry.countTokenEstimate();

  console.log(`\n=== 工具统计 ===`);
  console.log(`   全部工具：${allCount} 个`);
  console.log(`   活跃工具：${activeTools.length} 个`);
  console.log(`   延迟工具：${allCount - activeTools.length} 个`);
  console.log(
    `   Token 估算：～${estimate.active} (活跃) + ~${estimate.deferred} (延迟，不占 prompt)\n`,
  );

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const isContinue = process.argv.includes("--continue");
  const sessionId = "default";
  const store = new SessionStore("default");
  let messages: ModelMessage[] = [];

  if (isContinue && store.exists()) {
    messages = store.load();
    console.log(`[Session] 恢复会话，${messages.length} 条历史消息`);
  } else {
    console.log(`[Session] 新会话`);
  }

  const tracker = new UsageTracker('.usage/today.jsonl');
  // 每条消息的产生时间（下标 -> 毫秒时间戳），供 TTL 修剪使用
  const timestamps = new Map<number, number>();
  // 恢复的历史没有真实时间，按当前时间计，避免被误清除
  messages.forEach((_, i) => timestamps.set(i, Date.now()));

  // 根据 KV Cache 的工作原理——prompt 进行排列
  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("memoryContent", () => memoryStore.buildPromptSection())
    .pipe("sessionContext", sessionContext());

  const promptContext = {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: messages.length,
    sessionId,
  };

  console.log(`[模型] 当前使用 ${MODEL_ID}`);

  const systemPrompt = builder.build(promptContext);
  builder.debug(promptContext); // 显示每个 prompt pipe 的状态和长度，便于调试。

  // 当前上下文占用快照，供 /context 使用
  const buildSnapshot = () =>
    buildContextSnapshot({
      modelName: "DeepSeek V4.1 Flash",
      modelId: MODEL_ID,
      windowTokens: CONTEXT_WINDOW,
      systemPromptChars: systemPrompt.length,
      toolDescriptionChars: registry
        .getActiveTools()
        .reduce(
          (a, t) =>
            a + t.name.length + (t.description?.length || 0) + JSON.stringify(t.parameters || {}).length,
          0,
        ),
      memoryChars: 0,
      skillsChars: 0,
      messages,
    });

  function makePromptCtx(): PromptContext {
    return {
      toolCount: registry.getActiveTools().length,
      deferredToolSummary: registry.getDeferredToolSummary(),
      sessionMessageCount: messages.length,
      sessionId: 'default'
    }
  }

  // 递归读取用户输入；每轮把新消息交给 agentLoop 处理后继续等待下一句。
  function ask() {
    rl.question("\nYou: ", async (input) => {
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        await registry.closeAllMCP();
        rl.close();
        return;
      }

      const ctx: CommandContext = {
        messages,
        timestamps,
        registry,
        builder,
        tracker,
        sessionStore: store,
        modelName: "DeepSeek V4.1 Flash",
        modelId: MODEL_ID,
        ask,
        makePromptCtx,
        memoryStore,
      }

      const handled = dispath(trimmed, ctx)

      const userMessage: ModelMessage = { role: "user", content: trimmed };
      messages.push(userMessage);
      timestamps.set(messages.length - 1, Date.now());
      store.append(userMessage);

      // 每次调用模型前执行三层防线：截断超长结果、总量预算、TTL 修剪
      const def = applyDefense(messages, timestamps);
      messages = def.messages;
      if (def.truncated + def.compacted + def.softPruned + def.hardPruned > 0) {
        console.log(
          `[防线] 截断 ${def.truncated}, 预算清理 ${def.compacted}, 软修剪 ${def.softPruned}, 硬清除 ${def.hardPruned}`,
        );
      }

      const beforeLength = messages.length;
      await agentLoop(model, registry, messages, systemPrompt, tracker);

      // 记录本轮新增消息的时间并落盘
      const newMessages = messages.slice(beforeLength);
      const now = Date.now();
      for (let i = beforeLength; i < messages.length; i++)
        timestamps.set(i, now);
      store.appendAll(newMessages);

      const tokens = estimateMessageTokens(messages);
      console.log(
        `  [Token] ~${tokens} tokens (${Math.round((tokens / CONTEXT_WINDOW) * 100)}%)`,
      );

      ask();
    });
  }

  console.log('\nSuper Agent v0.5 — MCP (type "exit" to quit)');
  console.log("试试：");
  console.log("  /usage    — 累计 token 用量、cache 命中率、节省金额");
  console.log("  /context  — 查看上下文占用矩阵");
  console.log("  /model    — 查看服务商状态与当前使用的模型\n");
  console.log("  1. 找出项目里所有 TODO");
  console.log(
    "  2. 去 https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling 看下文档总结",
  );
  console.log("  3. 做一个待办清单的网页应用\n");
  console.log("  4. 搜索一下 Vercel AI SDK 最新版本");
  console.log("  5. 2026 年最流行的 Agent 框架是什么");
  console.log("  6. 帮我查一下 TypeScript 5.8 有什么新特性\n");

  console.log("  7. 查看 vercel/ai 的 issues");
  console.log("  8. 搜索 MCP 相关的仓库\n");

  ask();
}

main().catch(console.error);
