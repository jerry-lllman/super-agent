import { ModelMessage } from "ai";
import { ToolRegistry } from "../tools/registry";
import { PromptBuilder, PromptContext } from "../context/prompt-builder";
import { UsageTracker } from "../usage/tracker";
import { SessionStore } from "../session/store";
import { ModelRouter } from "../llm/router";

export interface CommandContext {
  messages: ModelMessage[];
  timestamps: Map<number, number>;
  registry: ToolRegistry;
  builder: PromptBuilder;
  tracker: UsageTracker;
  // sessionStore: SessionStore;
  router: ModelRouter;
  makePromptCtx: () => PromptContext;
  ask: () => void;
  memoryStore?: any;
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
