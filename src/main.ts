import "dotenv/config";
import fs from "node:fs";
import { join } from "node:path";
import { type ModelMessage } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import { createInterface } from "node:readline";
import { loadConfig } from "./config/loader";
import type { SuperAgentConfig } from "./config/schema";
import { ToolRegistry } from "./tools/registry";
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
import { estimateMessageTokens } from "./context/defense";
import { UsageTracker } from "./usage/tracker";
import { createToolSearchTool } from "./tools/tool-search";
import { CommandContext, createDispatcher } from "./commands";
import { contextCommands } from "./commands/context";
import { MemoryStore } from "./memory/store";
import { createMemoryTool } from "./tools/memory-tools";
import { memoryCommands } from "./commands/memory";
import {
  createDashScopeEmbedder,
  embed,
  type EmbeddingFn,
} from "./rag/embedder";
import { createRagTools } from "./tools/rag-tools";
import { ragCommands } from "./commands/rag";
import { chunkDocument } from "./rag/chunker";
import { SqliteVectorStore } from "./rag/sqlite-store";
import { memoryContext, ragContext } from "./context/prompt-pipes";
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
import { LocalTraceRecorder } from "./trace/recorder";

// ── 加载配置 ────────────────────────────────
const config = loadConfig();

const UNRESOLVED_ENV_RE = /\$\{[A-Z_][A-Z0-9_]*\}/;

function assertResolved(value: string, field: string): void {
  if (UNRESOLVED_ENV_RE.test(value)) {
    throw new Error(`配置项 ${field} 引用的环境变量未设置，请检查 .env`);
  }
}

function createModel(cfg: SuperAgentConfig["model"]) {
  if (!cfg.apiKey) {
    throw new Error(
      `模型 ${cfg.provider}/${cfg.name} 缺少 apiKey，请运行 pnpm run init 生成配置，` +
      "或在 super-agent.config.json 中设置 apiKey",
    );
  }
  if (!cfg.name) {
    throw new Error(`模型 provider 为 ${cfg.provider} 时必须配置 name`);
  }
  if (cfg.provider === "custom" && !cfg.baseURL) {
    throw new Error("模型 provider 为 custom 时必须配置 baseURL");
  }
  assertResolved(cfg.apiKey, "model.apiKey");
  assertResolved(cfg.baseURL, "model.baseURL");

  switch (cfg.provider) {
    case "deepseek":
      return createDeepSeek({
        baseURL: cfg.baseURL,
        apiKey: cfg.apiKey,
      })(cfg.name);
    case "dashscope":
    case "openai":
    case "custom":
      return createOpenAI({
        baseURL: cfg.baseURL,
        apiKey: cfg.apiKey,
      }).chat(cfg.name);
  }
}

const model = createModel(config.model);

// ── Registry ────────────────────────────────
const registry = new ToolRegistry();
registry.register(...allTools);
registry.register(createToolSearchTool(registry));

// ── Memory ────────────────────────────────
const memoryStore = new MemoryStore(config.memory.dataDir);
memoryStore.init();
registry.register(createMemoryTool(memoryStore));

// ── RAG ────────────────────────────────
// 默认关闭，只有显式启用 rag.enabled 才初始化，避免调用收费的 DashScope Embedding API
let vectorStore: SqliteVectorStore | undefined;
let embedFn: EmbeddingFn | undefined;
if (config.rag.enabled) {
  if (!config.rag.embeddingApiKey) {
    throw new Error(
      "rag.enabled 为 true 时必须配置 rag.embeddingApiKey（DashScope API Key）",
    );
  }
  assertResolved(config.rag.embeddingApiKey, "rag.embeddingApiKey");
  vectorStore = new SqliteVectorStore("knowledge.db");
  embedFn = createDashScopeEmbedder(config.rag.embeddingApiKey);
  registry.register(...createRagTools(vectorStore, embedFn));
}

// ── Skills ────────────────────────────────
const skillLoader = new SkillLoader(".");
skillLoader.load(); // 只为填充内部 map，列表由 buildPromptSection 注入 System Prompt
const activeSkills = new Set<string>();

// ── Plugins ────────────────────────────────
const pluginManager = new PluginManager(registry);
const availablePlugins = new Map<string, PluginDefinition>([
  ["supabase", supabasePlugin],
]);

// ── Security: Hook Pipeline ────────────────────────────────
const hookPipeline = new HookPipeline();

// 示例 Pre Hook: 写文件前记录日志
if (config.security.auditLog) {
  hookPipeline.registerPre("audit-log", (toolName, input) => {
    if (toolName === "write_file" || toolName === "edit_file") {
      const path = (input as any)?.path || "unknown";
      console.log(`  [audit] 文件写入操作: ${toolName} → ${path}`);
    }
    return { action: "allow" };
  });
}

// 示例 Post Hook: 给 bash 输出加时间戳
if (config.security.bashTimestamp) {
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
}

registry.setHookPipeline(hookPipeline);
registry.setRole(config.security.defaultRole);

// ── Cron Service ────────────────────────────────
const cronService = config.cron.enabled
  ? new CronService(config.cron.dataDir)
  : undefined;
if (cronService) {
  registry.register(createCronTool(cronService));
}

// ── Sub-Agent ────────────────────────────────
const agentRegistry = new SubAgentRegistry({
  maxSpawnDepth: config.agents.maxSpawnDepth,
  maxConcurrent: config.agents.maxConcurrent,
  defaultTimeout: config.agents.defaultTimeout,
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
  .pipe("memoryContent", memoryContext(memoryStore));
if (vectorStore) {
  builder.pipe("ragContext", ragContext(vectorStore));
}
builder
  // skills 放在 memory 之后、session 之前：激活状态变化频率介于两者之间
  .pipe("skills", () => skillLoader.buildPromptSection(activeSkills))
  .pipe("sessionContext", sessionContext());

// ── Channel Gateway ────────────────────────────────
const gateway = new ChannelGateway({
  model,
  registry,
  buildSystem: () => builder.build(makePromptCtx()),
});

const feishuConfig = config.channels.feishu;
if (feishuConfig.enabled) {
  if (!feishuConfig.appId || !feishuConfig.appSecret) {
    console.log("  ⚠ 飞书 Channel 已启用，但缺少 appId 或 appSecret，跳过注册");
  } else {
    assertResolved(feishuConfig.appId, "channels.feishu.appId");
    assertResolved(feishuConfig.appSecret, "channels.feishu.appSecret");
    gateway.register(
      new FeishuChannel({
        appId: feishuConfig.appId,
        appSecret: feishuConfig.appSecret,
      }),
    );
  }
}

// ── Commands ────────────────────────────────
const dispatch = createDispatcher([
  ...contextCommands,
  ...memoryCommands,
  ...(vectorStore ? ragCommands : []),
  ...dreamCommands,
  ...createSkillCommands(skillLoader, activeSkills),
  ...createPluginCommands(pluginManager, availablePlugins),
  ...createChannelCommands(gateway),
  ...createSecurityCommands(registry, hookPipeline),
  ...(cronService ? createCronCommands(cronService) : []),
  ...createAgentCommands(agentRegistry),
]);

function makePromptCtx(): PromptContext {
  return {
    toolCount: registry.getActiveTools().length,
    deferredToolSummary: registry.getDeferredToolSummary(),
    sessionMessageCount: 0,
    sessionId: config.session.id,
  };
}

// 启动时按配置把 docsDir 下的 Markdown 文档导入知识库；默认不自动导入，避免静默计费
async function autoIngestDocs(): Promise<void> {
  if (!vectorStore || !embedFn) return;

  const { docsDir } = config.rag;
  if (!fs.existsSync(docsDir)) return;

  const files = fs.readdirSync(docsDir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) return;

  console.log(`  发现 ${files.length} 个文档，自动导入知识库...`);
  for (const file of files) {
    const path = join(docsDir, file);
    const text = fs.readFileSync(path, "utf-8");
    const chunks = chunkDocument(path, text);
    const embeddings = await embed(
      embedFn,
      chunks.map((c) => c.text),
    );
    vectorStore.addBatch(
      chunks.map((c, i) => ({ chunk: c, embedding: embeddings[i] })),
    );
    console.log(`    ${file} → ${chunks.length} 个片段`);
  }
  console.log(`  知识库就绪，共 ${vectorStore.size()} 个片段\n`);
}

// 启动 Agent：注册工具、构造系统提示、初始化命令行交互循环。
export async function startAgent() {
  // 这个每次都耗时，先注释掉
  // await connectGithubMCP(registry);

  // 启动时按配置加载插件
  console.log("  加载插件...");
  for (const pluginConfig of config.plugins) {
    if (!pluginConfig.enabled) continue;
    const definition = availablePlugins.get(pluginConfig.name);
    if (!definition) {
      console.log(`  ✗ ${pluginConfig.name} — 未注册`);
      continue;
    }
    try {
      const tools = await pluginManager.load(definition, pluginConfig.config);
      console.log(`  ✓ ${pluginConfig.name} — ${tools.length} 个工具`);
    } catch {
      console.log(`  ✗ ${pluginConfig.name} — 加载失败`);
    }
  }

  // 启动 Channel
  console.log("  启动 Channel...");
  await gateway.startAll();

  if (cronService) {
    cronService.load();
    cronService.setExecutor({
      runAgentPrompt: async (prompt, timeout) => {
        const cronMessages: ModelMessage[] = [
          { role: "user", content: prompt },
        ];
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
    console.log(`  Cron: ${cronService.list().length} 个任务已加载`);
  } else {
    console.log("  Cron: 已禁用");
  }

  const store = new SessionStore(config.session.id);
  let messages: ModelMessage[] = [];
  // 每条消息的产生时间（下标 -> 毫秒时间戳），供 TTL 修剪使用
  const timestamps = new Map<number, number>();
  const tracker = new UsageTracker(config.usage.trackingFile);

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
        cronService?.stop();
        await gateway.stopAll();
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
        modelId: config.model.name,
        contextWindowTokens: config.model.contextWindow,
        skillLoader,
        activeSkills,
        vectorStore,
      };

      const handled = dispatch(trimmed, ctx);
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
      const trace = await LocalTraceRecorder.start({
        sessionId: config.session.id,
        model: model?.modelId || config.model.name,
      });

      try {
        await agentLoop(model, registry, messages, currentSystem, tracker, undefined, undefined, undefined, trace);
        await trace.finish('completed');
        console.log(`  [Trace] ${trace.filePath}`);
      } catch (error) {
        await trace.finish('failed', error);
        console.error(`  [Agent] ${error instanceof Error ? error.message : String(error)}`);
        ask();
        return;
      }

      const newMessages = messages.slice(beforeLen);
      const now = Date.now();
      for (let i = beforeLen; i < messages.length; i++) timestamps.set(i, now);
      store.appendAll(newMessages);

      console.log(`  [Token] ~${estimateMessageTokens(messages)} tokens`);
      ask();
    });
  }

  console.log(`Super Agent v${config.version} (type "exit" to quit)`);
  console.log(
    `  当前角色: ${registry.getRole()}，可用工具: ${registry.getActiveTools().length} 个`,
  );
  console.log(`  模型: ${config.model.provider}/${config.model.name}`);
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
  if (vectorStore) {
    console.log("  /rag             — 查看知识库状态");
    console.log("  ingest <path>    — 导入文档到知识库");
  }
  console.log("");

  if (config.rag.enabled && config.rag.autoIngest) {
    try {
      await autoIngestDocs();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`  ✗ 自动导入知识库失败: ${message}`);
    }
  }

  ask();
}
