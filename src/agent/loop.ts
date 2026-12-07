import { streamText, type ModelMessage } from "ai";
import { ToolRegistry } from "../tools/registry";
import {
  detect,
  recordCall,
  recordResult,
  resetHistory,
} from "./loop-detection";
import { isRetryable, shouldFailover, calculateDelay, sleep } from "./retry";
import type { ModelRouter } from "../llm/router";
import { normalizeUsage, UsageTracker } from "../usage/tracker";

const MAX_STEPS = 15;
const MAX_RETRIES = 3;
// 同一服务商连续失败几次后切换到下一个
const FAILOVER_AFTER = 2;
// const TOKEN_BUDGET = 50000;

// 执行一次完整的 Agent 推理循环：流式生成、处理工具调用、重试和预算控制。
export async function agentLoop(
  router: ModelRouter,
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
    console.log(`\n--- Step ${step} [${router.current.label} @ ${router.current.baseURL}] ---`);

    let hasToolCall = false;
    let fullText = "";
    let shouldBreak = false;
    let lastToolCall: { name: string; input: unknown } | null = null;
    // 跟踪终端光标是否已在行首，避免 text-delta 尾随换行与调用行的前置换行叠加成多条空行。
    let atLineStart = true;
    let stepResponse: any;
    let stepUsage: any;

    for (let attempt = 1; ; attempt++) {
      try {
        // 每次尝试都重新创建流，避免失败后的半截响应污染下一轮重试。
        const result = streamText({
          model: router.current.model,
          system,
          tools: registry.toAISDKFormat(),
          messages,
          maxRetries: 0,
          onError: ({ error }) => {
            const msg = error instanceof Error ? error.message : String(error);
            console.error(`❌ [stream error] ${msg}`);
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
              atLineStart = part.text.endsWith("\n");
              break;

            case "tool-call": {
              hasToolCall = true;
              lastToolCall = { name: part.toolName, input: part.input };
              const callLine = `[调用: ${part.toolName}(${JSON.stringify(part.input)})]`;
              console.log(atLineStart ? callLine : `\n${callLine}`);
              atLineStart = false;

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
              console.log(`  [结果: ${part.toolName}] ${preview}`);
              atLineStart = true;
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
        const reason = error instanceof Error ? error.message : String(error);
        // 同一服务商失败次数够多，或者这类错误重试没用（如 401/404），就换一家
        if (shouldFailover(error) && (attempt >= FAILOVER_AFTER || !isRetryable(error))) {
          const from = router.current.label;
          const next = router.failover();
          if (next) {
            console.log(`\n  [切换服务商] ${from} 不可用 (${reason.slice(0, 80)}) → ${next.label}`);
            attempt = 0; // 新服务商重新计数
            hasToolCall = false;
            fullText = "";
            shouldBreak = false;
            lastToolCall = null;
            continue;
          }
        }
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


    const responseMessages = stepResponse!.messages as ModelMessage[];
    messages.push(...responseMessages);

    const norm = normalizeUsage(stepUsage)
    const stepRecord = tracker?.record(router.current.modelId, norm)
    totalTokens += norm.inputTokens + norm.outputTokens + norm.cacheReadTokens + norm.cacheWriteTokens

    if (stepRecord && (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0)) {
      const tag = norm.cacheReadTokens > 0 ? `\x1b[38;5;36m✓ cache hit\x1b[0m` : `\x1b[38;5;220m✎ cache write\x1b[0m`;
      const detail = norm.cacheReadTokens > 0 ? `read ${norm.cacheReadTokens}` : `write ${norm.cacheWriteTokens}`
      console.log(`    [${tag}] ${detail} tokens · 本步 $${stepRecord.cost.toFixed(5)} `)
    }

    // if (totalTokens > TOKEN_BUDGET * 0.9) {
    //   console.log(
    //     `  [Token] ${totalTokens}/${TOKEN_BUDGET} (${Math.round((totalTokens / TOKEN_BUDGET) * 100)}%)`,
    //   );
    // }
    // if (totalTokens > TOKEN_BUDGET) {
    //   console.log("\n[Token 预算耗尽]");
    //   break;
    // }

    if (!hasToolCall) {
      if (fullText && !atLineStart) console.log();
      break;
    }

    console.log("  \u2192 继续下一步...");
  }

  if (step >= MAX_STEPS) {
    console.log("\n[达到最大步数]");
  }
}
