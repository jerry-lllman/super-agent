import "dotenv/config";
import { type ModelMessage } from "ai";
import { ModelRouter } from "./llm/router";

import { createInterface } from "node:readline";
import { ToolDefinition, ToolRegistry } from "./tools/registry";
import { allTools } from "./tools";
import { agentLoop } from "./agent/loop";
import { IMCPClient, MCPClient } from "./tools/mcp-client";
import { SessionStore } from "./session/store";
import {
  coreRules,
  deferredTools,
  PromptBuilder,
  sessionContext,
  toolGuide,
} from "./context/prompt-builder";
import { applyDefense, estimateMessageTokens } from "./context/defense";
import { UsageTracker } from "./usage/tracker";
import { buildContextSnapshot, renderContextView, renderUsageView } from "./context/view";

const CONTEXT_WINDOW = 200_000;

// 服务商和模型按 providers.json 的顺序作为优先级，当前服务商挂了自动切下一个
const router = ModelRouter.fromFile(
  process.env.PROVIDERS_FILE ?? new URL("../providers.json", import.meta.url).pathname,
);

const registry = new ToolRegistry();
registry.register(...allTools);

const toolSearchTool: ToolDefinition = {
  name: "tool_search",
  description: "获取延迟工具的完整定义",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
  isConcurrencySafe: true,
  isReadOnly: true,
  execute: async ({ query }: { query: string }) => {
    const results = registry.searchTools(query);
    if (results.length === 0) return `没有找到工具: ${query}`;
    return results.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  },
};
registry.register(toolSearchTool);

// 根据环境和配置连接真实 GitHub MCP；失败或缺少凭据时跳过 MCP 注册。
async function connectMCP() {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;

  let canSpawn = true;
  try {
    const { execSync } = await import("node:child_process");
    execSync("echo test", { stdio: "ignore" });
  } catch {
    canSpawn = false;
  }

  if (githubToken && canSpawn) {
    const useOfficialSDK = process.env.MCP_IMPL === "official";
    const implLabel = useOfficialSDK ? "官方 SDK" : "自定义实现";
    console.log(`\n正在连接 Github MCP 服务器 (${implLabel})...`);

    try {
      let client: IMCPClient;
      if (useOfficialSDK) {
        const { MCPOfficialClient } =
          await import("./tools/mcp-client-official");
        client = new MCPOfficialClient(
          "npx",
          ["-y", "@modelcontextprotocol/server-github"],
          { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken },
        );
      } else {
        client = new MCPClient(
          "npx",
          ["-y", "@modelcontextprotocol/server-github"],
          { GITHUB_PERSONAL_ACCESS_TOKEN: githubToken },
        );
      }

      const tools = await registry.registerMCPServer("github", client);
      console.log(`   已注册 ${tools.length} 个 MCP 工具`);
      return;
    } catch (error) {
      console.log(
        `   Github MCP连接失败：${error instanceof Error ? error.message : error}`,
      );
    }
  }

  if (!githubToken) {
    console.log(
      "\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，跳过 Github MCP 服务器连接",
    );
  }
}

// 启动 Agent：注册工具、构造系统提示、初始化命令行交互循环。
async function main() {
  await connectMCP();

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
    .pipe("sessionContext", sessionContext());

  const promptContext = {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: messages.length,
    sessionId,
  };

  console.log(`[模型] 当前使用 ${router.current.label} @ ${router.current.baseURL}`);

  const systemPrompt = builder.build(promptContext);
  builder.debug(promptContext); // 显示每个 prompt pipe 的状态和长度，便于调试。

  // 当前上下文占用快照，供 /context 使用
  const buildSnapshot = () =>
    buildContextSnapshot({
      modelName: router.current.label,
      modelId: router.current.modelId,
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

      if (trimmed === "/usage") {
        console.log(renderUsageView(tracker));
        ask();
        return;
      }
      if (trimmed === "/context") {
        console.log(renderContextView(buildSnapshot()));
        ask();
        return;
      }

      if (trimmed === "/model") {
        for (const r of router.list()) {
          const state = r.coolingSeconds > 0 ? `冷却中 ${r.coolingSeconds}s` : "可用";
          console.log(`  ${r.current ? "▶" : " "} ${r.label}  [${state}]`);
        }
        ask();
        return;
      }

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
      // 每轮先选优先级最高的可用服务商，冷却结束后会自动切回来
      router.pick();

      await agentLoop(router, registry, messages, systemPrompt, tracker);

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
