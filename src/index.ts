import "dotenv/config";
import { type ModelMessage } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";

// 仅用于下方启动时自动导入 docs/ 到 RAG 知识库；RAG 已停用，如需恢复请取消注释
// import fs from "node:fs";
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
import { createToolSearchTool } from "./tools/tool-search";
import { CommandContext, createDispatcher } from "./commands";
import { contextCommands } from "./commands/context";
import { MemoryStore } from "./memory/store";
import { createMemoryTool } from "./tools/memory-tools";
import { memoryCommands } from "./commands/memory";
// [RAG 入口已注释停用] 默认依赖阿里云 DashScope Embedding API（收费），避免启动或检索时产生费用；
// 如需零成本启用本地 RAG（Ollama / 本地 ONNX 模型 / 纯 FTS5），请参考 docs/zero-cost-rag.md
// import { createDashScopeEmbedder, embed } from "./rag/embedder";
// import { createRagTools } from "./tools/rag-tools";
// import { ragCommands } from "./commands/rag";
// import { chunkDocument } from "./rag/chunker";
// import { SqliteVectorStore } from "./rag/sqlite-store";
import { memoryContext /*, ragContext */ } from "./context/prompt-pipes";
import { dreamCommands } from "./commands/dream";
import { SkillLoader } from "./skills/loader";
import { createSkillCommands } from "./commands/skill";
import { createPluginCommands } from "./commands/plugin";
import { PluginManager } from "./plugins/manager";
import { supabasePlugin } from "./plugins/supabase-plugin";
import { PluginDefinition } from "./plugins/types";
import { ChannelGateway } from "./channels/gateway";
import { FeishuChannel } from "./channels/feishu";
import { createChannelCommands } from "./commands/channel";
import { HookPipeline } from "./security/hooks";
import { createSecurityCommands } from "./commands/security";
import { CronService } from "./cron/service";
import { createCronTool } from "./tools/cron-tools";
import { createCronCommands } from "./commands/cron";
import { SubAgentRegistry } from "./agents/registry";
import { SpawnContext } from "./agents/spawn";
import { createSpawnTool } from "./tools/spawn-tools";
import { createAgentCommands } from "./commands/agent";

// LLM_PROVIDER=qwen 时直连阿里百炼（DashScope 兼容模式），否则使用 DeepSeek
const USE_QWEN = process.env.LLM_PROVIDER === "qwen";
const MODEL_ID = USE_QWEN ? "qwen-plus-latest" : "deepseek-v4.1-flash";
// 上下文窗口大小（tokens），/context 的矩阵分母；换模型时可用环境变量覆盖
const CONTEXT_WINDOW_TOKENS =
  Number(process.env.CONTEXT_WINDOW_TOKENS) || 1_000_000;

// RAG 入口已停用，仅在使用 Qwen（LLM_PROVIDER=qwen）时才需要 DASHSCOPE_API_KEY
if (USE_QWEN && !process.env.DASHSCOPE_API_KEY) {
  throw Error("LLM_PROVIDER=qwen 时需要配置 DASHSCOPE_API_KEY");
}

const model = USE_QWEN
  ? createOpenAI({
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey: process.env.DASHSCOPE_API_KEY,
    }).chat(MODEL_ID)
  : createDeepSeek({
      baseURL: process.env.SUPER_AI_API_BASE_URL,
      apiKey: process.env.SUPER_AI_API_KEY,
    })(MODEL_ID);

// ── Registry ────────────────────────────────
const registry = new ToolRegistry();
registry.register(...allTools);
registry.register(createToolSearchTool(registry));

// ── Memory ────────────────────────────────
const memoryStore = new MemoryStore(".");
memoryStore.init();
registry.register(createMemoryTool(memoryStore));

// ── RAG（已停用，避免调用收费的 DashScope Embedding API）────────────────────────────────
// 如需恢复或改为零成本本地 Embedding，请参考 docs/zero-cost-rag.md 后取消以下注释
// const vectorStore = new SqliteVectorStore("knowledge.db");
// const embedFn = createDashScopeEmbedder(process.env.DASHSCOPE_API_KEY!);
// registry.register(...createRagTools(vectorStore, embedFn));

// ── Skills ────────────────────────────────
const skillLoader = new SkillLoader(".");
skillLoader.load(); // 只为填充内部 map，列表由 buildPromptSection 注入 System Prompt
const activeSkills = new Set<string>();

// ── Plugins ────────────────────────────────
const pluginManager = new PluginManager(registry);
const availablePlugins = new Map<string, PluginDefinition>([
  ["supabase", supabasePlugin], // 是直接写死在项目里面的，调研一下这个真实的产品怎么做
]);

// ── Security: Hook Pipeline ────────────────────────────────
const hookPipeline = new HookPipeline();

// 示例 Pre Hook: 写文件前记录日志
hookPipeline.registerPre("audit-log", (toolName, input) => {
  if (toolName === "write_file" || toolName === "edit_file") {
    const path = (input as any)?.path || "unknown";
    console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
  }
  return { action: "allow" };
});

// 示例 Post Hook: 给 bash 输出加时间戳
hookPipeline.registerPost("bash-timestamp", (toolName, _input, output) => {
  if (toolName === "bash") {
    const timestamp = new Date().toISOString();
    return {
      action: "modify",
      modifiedOutput: `[${timestamp}]\n${output}`,
    };
  }
  return { action: "allow" };
});

registry.setHookPipeline(hookPipeline);

// ── Cron Service ────────────────────────────────
const cronService = new CronService(".");
registry.register(createCronTool(cronService));

// ── Sub-Agent ────────────────────────────────
const agentRegistry = new SubAgentRegistry({
  maxSpawnDepth: 1,
  maxConcurrent: 3,
});
function getSpawnCtx(): SpawnContext {
  return {
    model,
    registry,
    agentRegistry,
    buildSystem: () => builder.build(makePromptCtx()),
    currentDepth: 0,
  };
}

registry.register(createSpawnTool(agentRegistry, getSpawnCtx));

// ── Prompt Builder  ────────────────────────────────
// 根据 KV Cache 的工作原理——prompt 进行排列
const builder = new PromptBuilder()
  .pipe("coreRules", coreRules())
  .pipe("toolGuide", toolGuide())
  .pipe("deferredTools", deferredTools())
  .pipe("memoryContent", memoryContext(memoryStore))
  // .pipe("ragContext", ragContext(vectorStore)) // [RAG 已停用] 不再向 System Prompt 注入知识库提示
  // skills 放在 memory 之后、session 之前：激活状态变化频率介于两者之间
  .pipe("skills", () => skillLoader.buildPromptSection(activeSkills))
  .pipe("sessionContext", sessionContext());

// ── Channel Gateway ────────────────────────────────
const gateway = new ChannelGateway({
  model,
  registry,
  buildSystem: () => builder.build(makePromptCtx()),
});

if (process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET) {
  const feishuChannel = new FeishuChannel({
    appId: process.env.FEISHU_APP_ID,
    appSecret: process.env.FEISHU_APP_SECRET,
  });
  gateway.register(feishuChannel);
}

// ── Commands ────────────────────────────────
const dispath = createDispatcher([
  ...contextCommands,
  ...memoryCommands,
  // ...ragCommands, // [RAG 已停用] 对应 /rag 与 ingest <path> 命令
  ...dreamCommands,
  ...createSkillCommands(skillLoader, activeSkills),
  ...createPluginCommands(pluginManager, availablePlugins),
  ...createChannelCommands(gateway),
  ...createSecurityCommands(registry, hookPipeline),
  ...createCronCommands(cronService),
  ...createAgentCommands(agentRegistry)
]);

function makePromptCtx(): PromptContext {
  return {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: 0,
    sessionId: "default",
  };
}

// 启动 Agent：注册工具、构造系统提示、初始化命令行交互循环。
async function main() {
  // 这个每次都耗时，先注释掉
  // await connectGithubMCP(registry);

  // 启动时自动加载插件
  console.log("  加载插件...");
  for (const [name, def] of availablePlugins) {
    try {
      const tools = await pluginManager.load(def);
      console.log(`  ✓ ${name} — ${tools.length} 个工具`);
    } catch {
      console.log(`  ✗ ${name} — 加载失败`);
    }
  }

  // 启动 Channel
  console.log("  启动 Channel...");
  await gateway.startAll();

  cronService.load();
  cronService.setExecutor({
    runAgentPrompt: async (prompt, timeout) => {
      const cronMessages: ModelMessage[] = [{ role: "user", content: prompt }];
      const system = builder.build(makePromptCtx());
      await agentLoop(model, registry, cronMessages, system);
      const lastMsg = cronMessages[cronMessages.length - 1];
      if (!lastMsg) return "(无输出)";
      if (typeof lastMsg.content === "string") return lastMsg.content;
      if (Array.isArray(lastMsg.content)) {
        return (
          lastMsg.content
            .filter((p: any) => p.type === "text")
            .map((p: any) => p.text)
            .join("") || "(无输出)"
        );
      }
      return String(lastMsg.content);
    },
    notify: (message) => {
      console.log(`\n${message}`);
    },
  });
  cronService.start();
  const cronJobs = cronService.list();
  console.log(`  Cron: ${cronJobs.length} 个任务已加载`);

  const store = new SessionStore();
  let messages: ModelMessage[] = [];
  // 每条消息的产生时间（下标 -> 毫秒时间戳），供 TTL 修剪使用
  const timestamps = new Map<number, number>();
  const tracker = new UsageTracker(".usage/today.jsonl");

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  // 递归读取用户输入；每轮把新消息交给 agentLoop 处理后继续等待下一句。
  function ask() {
    rl.question("\nYou: ", async (input) => {
      const trimmed = input.trim();
      if (!trimmed || trimmed === "exit") {
        console.log("Bye!");
        cronService.stop()
        await gateway.stopAll()
        await registry.closeAllMCP();
        await pluginManager.unloadAll();
        rl.close();
        return;
      }

      const ctx: CommandContext = {
        model,
        messages,
        timestamps,
        registry,
        builder,
        tracker,
        sessionStore: store,
        makePromptCtx,
        ask,
        memoryStore,
        modelId: MODEL_ID,
        contextWindowTokens: CONTEXT_WINDOW_TOKENS,
        skillLoader,
        activeSkills,
        // vectorStore, // [RAG 已停用] 恢复 RAG 时一并取消注释
      };

      const handled = dispath(trimmed, ctx);
      if (handled === "async") return;
      if (handled) {
        ask();
        return;
      }

      const userMessage: ModelMessage = { role: "user", content: trimmed };
      messages.push(userMessage);
      timestamps.set(messages.length - 1, Date.now());
      store.append(userMessage);

      const currentSystem = builder.build(makePromptCtx());
      const beforeLen = messages.length;
      await agentLoop(model, registry, messages, currentSystem, tracker);

      const newMessages = messages.slice(beforeLen);
      const now = Date.now();
      for (let i = beforeLen; i < messages.length; i++) timestamps.set(i, now);
      store.appendAll(newMessages);

      console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
      ask();
    });
  }

  console.log('Super Agent v0.17 — Permissions & Hooks (type "exit" to quit)');
  console.log("快捷命令：");
  console.log("  /role [角色]      — 查看/切换角色 (owner|collaborator|guest)");
  console.log("  /hooks            — 查看 Hook 管线");
  console.log("  /channel         — 查看通道状态");
  console.log("  /plugin          — 查看插件状态");
  console.log("  /skills          — 查看 skills");
  console.log("  /memory         — 查看记忆（带 ⚠️ 标记）");
  console.log("  /lint           — 扫描记忆库");
  console.log("  /dream          — 记忆整理（lint → 清理 → 合并 → 报告）");
  console.log("  /context        — context 占用矩阵");
  console.log("  /status          — 当前状态");
  // [RAG 已停用] 避免自动调用阿里云 DashScope Embedding 接口产生费用，零成本方案见 docs/zero-cost-rag.md
  // console.log("  ingest <path>   — 导入文档到知识库");
  // console.log("  /rag            — 查看知识库状态");
  console.log("");

  // [RAG 已停用] 原本每次启动都会遍历 docs/*.md 调用 DashScope Embedding API 重新向量化，
  // 容易在无感知情况下产生计费；如需启用请先按 docs/zero-cost-rag.md 切换为零成本方案再取消注释。
  // if (fs.existsSync("docs")) {
  //   const files = fs.readdirSync("docs").filter((f) => f.endsWith(".md"));
  //   if (files.length > 0) {
  //     console.log(`  发现 ${files.length} 个文档，自动导入知识库...`);
  //     for (const f of files) {
  //       const path = `docs/${f}`;
  //       const text = fs.readFileSync(path, "utf-8");
  //       const chunks = chunkDocument(path, text);
  //       const embeddings = await embed(
  //         embedFn,
  //         chunks.map((c) => c.text),
  //       );
  //       vectorStore.addBatch(
  //         chunks.map((c, i) => ({ chunk: c, embedding: embeddings[i] })),
  //       );
  //       console.log(`    ${f} → ${chunks.length} 个片段`);
  //     }
  //     console.log(`  知识库就绪，共 ${vectorStore.size()} 个片段\n`);
  //   }
  // }

  ask();
}

main().catch(console.error);
