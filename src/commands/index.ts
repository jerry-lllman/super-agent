import { ModelMessage } from "ai";
import { ToolRegistry } from "../tools/registry";
import { PromptBuilder, PromptContext } from "../context/prompt-builder";
import { UsageTracker } from "../usage/tracker";
import { SessionStore } from "../session/store";
import { MemoryStore } from "../memory/store";
import { VectorStore } from "../rag/store";
import { SqliteVectorStore } from "../rag/sqlite-store";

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
  // RAG 入口已默认停用（见 src/index.ts），因此改为可选字段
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
