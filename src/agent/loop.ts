import { streamText, type ModelMessage } from "ai";
import { ToolRegistry } from "../tools/registry";
import {
  detect,
  recordCall,
  recordResult,
  resetHistory,
} from "./loop-detection.js";
import { isRetryable, calculateDelay, sleep } from "./retry.js";
import { normalizeUsage, type UsageTracker } from "../usage/tracker";

const MAX_STEPS = 15;
const MAX_RETRIES = 3;
const TOKEN_BUDGET = 50000;

// 执行一次完整的 Agent 推理循环：流式生成、处理工具调用、重试和预算控制。
export async function agentLoop(
  model: any,
  registry: ToolRegistry,
  messages: ModelMessage[],
  system: string,
  tracker?: UsageTracker,
) {
  let step = 0;
  let totalTokens = 0;
  resetHistory();

  while (step < MAX_STEPS) {
    step++;
    console.log(`\n--- Step ${step} ---`);

    let hasToolCall = false;
    let fullText = "";
    let shouldBreak = false;
    let lastToolCall: { name: string; input: unknown } | null = null;
    let stepResponse: any;
    let stepUsage: any;

    for (let attempt = 1; ; attempt++) {
      try {
        // 每次尝试都重新创建流，避免失败后的半截响应污染下一轮重试。
        const result = streamText({
          model,
          system,
          tools: registry.toAISDKFormat(),
          messages,
          maxRetries: 0,
          onError: ({ error }) => {
            console.error("❌ [stream error]", error);
          },
          // 关闭 DeepSeek v4 的 thinking 模式，避免多轮 + 工具调用时
          // 因 reasoning_content 校验失败而 400。对其它 provider 是无副作用的额外字段。
          providerOptions: {
            deepseek: { thinking: { type: "disabled" } },
          },
        });

        // fullStream 同时产出文本片段、工具调用和工具结果，这里统一分发处理。
        for await (const part of result.fullStream) {
          switch (part.type) {
            case "text-delta":
              process.stdout.write(part.text);
              fullText += part.text;
              break;

            case "tool-call": {
              hasToolCall = true;
              lastToolCall = { name: part.toolName, input: part.input };
              console.log(
                `\n[调用: ${part.toolName}(${JSON.stringify(part.input)})]`,
              );

              // 在真正记录本次调用前先检测重复模式，便于提前打断工具死循环。
              const detection = detect(part.toolName, part.input);
              if (detection.stuck) {
                console.log(`  ${detection.message}`);
                if (detection.level === "critical") {
                  shouldBreak = true;
                } else {
                  messages.push({
                    role: "user" as const,
                    content: `[系统提醒] ${detection.message}。请换一个思路解决问题，不要重复同样的操作。`,
                  });
                }
              }
              recordCall(part.toolName, part.input);
              break;
            }

            case "tool-result": {
              const output =
                typeof part.output === "string"
                  ? part.output
                  : JSON.stringify(part.output);
              const preview =
                output.length > 120 ? output.slice(0, 120) + "..." : output;
              console.log(`  [结果: ${part.toolName}] ${preview}\n`);
              if (lastToolCall) {
                recordResult(
                  lastToolCall.name,
                  lastToolCall.input,
                  part.output,
                );
              }
              break;
            }
          }
        }

        stepResponse = await result.response;
        stepUsage = await result.usage;
        break;
      } catch (error) {
        if (attempt > MAX_RETRIES || !isRetryable(error as Error)) throw error;
        const delay = calculateDelay(attempt);
        console.log(
          `  [重试] 第 ${attempt}/${MAX_RETRIES} 次，${delay}ms 后...`,
        );
        await sleep(delay);
        hasToolCall = false;
        fullText = "";
        shouldBreak = false;
        lastToolCall = null;
      }
    }

    if (shouldBreak) {
      console.log("\n[循环检测触发，Agent 已停止]");
      break;
    }

    // 将模型本轮产生的 assistant/tool 消息回填历史，供下一步继续推理。
    messages.push(...(stepResponse!.messages as ModelMessage[]));

    // 把 usage 规范化成四类 token，交给 tracker 累加并计算费用
    const norm = normalizeUsage(stepUsage);
    const stepRecord = tracker?.record(model?.modelId ?? "unknown", norm);
    totalTokens +=
      norm.inputTokens + norm.outputTokens + norm.cacheReadTokens + norm.cacheWriteTokens;

    // 命中或写入缓存时打印一行，让 cache 效果立刻可见
    if (stepRecord && (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0)) {
      const tag =
        norm.cacheReadTokens > 0
          ? "\x1b[38;5;36m✓ cache hit\x1b[0m"
          : "\x1b[38;5;220m✎ cache write\x1b[0m";
      const detail =
        norm.cacheReadTokens > 0
          ? `read ${norm.cacheReadTokens}`
          : `write ${norm.cacheWriteTokens}`;
      console.log(`  [${tag}] ${detail} tokens · 本步 $${stepRecord.cost.toFixed(5)}`);
    }

    if (totalTokens > TOKEN_BUDGET * 0.9) {
      console.log(
        `  [Token] ${totalTokens}/${TOKEN_BUDGET} (${Math.round((totalTokens / TOKEN_BUDGET) * 100)}%)`,
      );
    }
    if (totalTokens > TOKEN_BUDGET) {
      console.log("\n[Token 预算耗尽]");
      break;
    }

    if (!hasToolCall) {
      if (fullText) console.log();
      break;
    }

    console.log("  \u2192 继续下一步...");
  }

  if (step >= MAX_STEPS) {
    console.log("\n[达到最大步数]");
  }
}
