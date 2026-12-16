import { ModelMessage } from "ai";
import { ToolRegistry } from "../tools/registry";
import { PromptBuilder, PromptContext } from "../context/prompt-builder";
import { UsageTracker } from "../usage/tracker";
import { SessionStore } from "../session/store";
import { MemoryStore } from "../memory/store";
import { VectorStore } from "../rag/store";
import { SqliteVectorStore } from "../rag/sqlite-store";
import { SkillLoader } from "../skills/loader";

export interface CommandContext {
  model: any;
  messages: ModelMessage[];
  timestamps: Map<number, number>;
  registry: ToolRegistry;
  builder: PromptBuilder;
  tracker: UsageTracker;
  sessionStore: SessionStore;
  makePromptCtx: () => PromptContext;
  ask: () => void;
  memoryStore?: MemoryStore;
  // 当前模型信息：避免 /context、/status 里硬编码模型名与窗口大小
  modelId: string;
  contextWindowTokens: number;
  // Skills：/context 统计与 /status 展示用
  skillLoader: SkillLoader;
  activeSkills: Set<string>;
  // RAG 默认关闭，由 super-agent.config.json 的 rag.enabled 控制，因此改为可选字段
  vectorStore?: SqliteVectorStore;
  // [key: string]: any;
}

export type CommandHandler = (
  cmd: string,
  ctx: CommandContext,
) => boolean | "async";

export function createDispatcher(handlers: CommandHandler[]): CommandHandler {
  return (cmd, ctx) => {
    for (const h of handlers) {
      const result = h(cmd, ctx);
      if (result) return result;
    }
    return false;
  };
}
