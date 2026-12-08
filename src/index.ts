import "dotenv/config";
import { type ModelMessage } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";

import fs from "node:fs";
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
import { createDashScopeEmbedder, embed } from "./rag/embedder";
import { createRagTools } from "./tools/rag-tools";
import { ragCommands } from "./commands/rag";
import { chunkDocument } from "./rag/chunker";
import { memoryContext, ragContext } from "./context/prompt-pipes";
import { SqliteVectorStore } from "./rag/sqlite-store";

// LLM_PROVIDER=qwen 时直连阿里百炼（DashScope 兼容模式），否则使用 DeepSeek
const USE_QWEN = process.env.LLM_PROVIDER === "qwen";
const MODEL_ID = USE_QWEN ? "qwen-plus-latest" : "deepseek-v4.1-flash";

if (!process.env.DASHSCOPE_API_KEY) {
  throw Error("DASHSCOPE_API_KEY 不存在");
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

// ── RAG ────────────────────────────────
const vectorStore = new SqliteVectorStore("knowledge.db");
const embedFn = createDashScopeEmbedder(process.env.DASHSCOPE_API_KEY);
registry.register(...createRagTools(vectorStore, embedFn));

// ── Commands ────────────────────────────────
const dispath = createDispatcher([
  ...contextCommands,
  ...memoryCommands,
  ...ragCommands,
]);

// 启动 Agent：注册工具、构造系统提示、初始化命令行交互循环。
async function main() {
  await connectGithubMCP(registry);

  const store = new SessionStore();
  let messages: ModelMessage[] = [];
  // 每条消息的产生时间（下标 -> 毫秒时间戳），供 TTL 修剪使用
  const timestamps = new Map<number, number>();
  const tracker = new UsageTracker(".usage/today.jsonl");

  // 根据 KV Cache 的工作原理——prompt 进行排列
  const builder = new PromptBuilder()
    .pipe("coreRules", coreRules())
    .pipe("toolGuide", toolGuide())
    .pipe("deferredTools", deferredTools())
    .pipe("memoryContent", memoryContext(memoryStore))
    .pipe("ragContext", ragContext(vectorStore))
    .pipe("sessionContext", sessionContext());

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  function makePromptCtx(): PromptContext {
    return {
      toolCount: registry.getActiveTools().length,
      deferredToolSummary: registry.getDeferredToolSummary(),
      sessionMessageCount: messages.length,
      sessionId: "default",
    };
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
        // modelName: "DeepSeek V4.1 Flash",
        messages,
        timestamps,
        registry,
        builder,
        tracker,
        sessionStore: store,
        makePromptCtx,
        ask,
        memoryStore,
        vectorStore,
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

  console.log('Super Agent v0.11 — Memory System (type "exit" to quit)');
  console.log("快捷命令：");
  console.log("  /memory         — 查看所有记忆");
  console.log("  /memory search  — 搜索记忆");
  console.log("  /context        — 终端里看 context 占用矩阵");
  console.log("  /usage          — 累计 token 用量和成本");
  console.log("  status          — 当前消息数、token 和记忆数");
  console.log("");
  console.log(`  已加载 ${memoryStore.list().length} 条历史记忆`);
  console.log("");
  if (fs.existsSync("docs")) {
    const files = fs.readdirSync("docs").filter((f) => f.endsWith(".md"));
    if (files.length > 0) {
      console.log(`  发现 ${files.length} 个文档，自动导入知识库...`);
      const imported = new Set(vectorStore.sources());
      for (const f of files) {
        const path = `docs/${f}`;
        if (imported.has(path)) {
          console.log(`    ${f} → 已导入，跳过`);
          continue;
        }
        const text = fs.readFileSync(path, "utf-8");
        const chunks = chunkDocument(path, text);
        const embeddings = await embed(
          embedFn,
          chunks.map((c) => c.text),
        );
        vectorStore.addBatch(
          chunks.map((c, i) => ({ chunk: c, embedding: embeddings[i] })),
        );
        console.log(`    ${f} → ${chunks.length} 个片段`);
      }
      console.log(`  知识库就绪，共 ${vectorStore.size()} 个片段\n`);
    }
  }

  ask();
}

main().catch(console.error);
