import "dotenv/config";
import { createInterface } from "node:readline";
import fs from "node:fs";
import { CONFIG_FILE } from "./loader";
import { MODEL_PROVIDER_PRESETS, type ModelProvider } from "./model-presets";
import type { SuperAgentConfig } from "./schema";

// 只更新指定键，保留 .env 中的其它变量，避免初始化时误删已有配置
function updateEnvFile(updates: Record<string, string>): void {
  const existing = fs.existsSync(".env")
    ? fs.readFileSync(".env", "utf-8")
    : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));

  const merged = lines.map((line) => {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (match && pending.has(match[1])) {
      const value = pending.get(match[1])!;
      pending.delete(match[1]);
      return `${match[1]}=${value}`;
    }
    return line;
  });

  for (const [key, value] of pending) merged.push(`${key}=${value}`);
  while (merged.length > 0 && merged[merged.length - 1] === "") merged.pop();

  fs.writeFileSync(".env", merged.join("\n") + "\n");
}

export async function runInit() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string): Promise<string> =>
    new Promise((resolve) => {
      console.log(q);
      rl.question("  > ", resolve);
    });

  console.log("\n  Super Agent 初始化向导\n");

  if (fs.existsSync(CONFIG_FILE)) {
    const overwrite = await ask(`  ${CONFIG_FILE} 已存在，覆盖? (y/N): `);
    if (overwrite.toLowerCase() !== "y") {
      console.log("  已取消\n");
      rl.close();
      return;
    }
  }

  const envUpdates: Record<string, string> = {};

  console.log("  选择模型提供商:\n");
  console.log("    1. 阿里云百炼 Qwen (默认)");
  console.log("    2. DeepSeek\n");
  const providerChoice = (await ask("  提供商 [1]: ")) || "1";

  let provider: ModelProvider;
  let modelName: string;
  let modelBaseURL: string;
  let apiKeyPlaceholder: string;

  if (providerChoice === "2") {
    provider = "deepseek";
    const preset = MODEL_PROVIDER_PRESETS.deepseek;
    modelName =
      (await ask(`\n  DeepSeek 模型名称 [${preset.name}]: `)) || preset.name;
    modelBaseURL = preset.baseURL;
    apiKeyPlaceholder = "${SUPER_AI_API_KEY}";

    const apiKey = await ask(
      "  DeepSeek API Key (留空则从环境变量 SUPER_AI_API_KEY 读取): ",
    );
    if (apiKey) envUpdates.SUPER_AI_API_KEY = apiKey;
  } else {
    provider = "dashscope";
    const preset = MODEL_PROVIDER_PRESETS.dashscope;
    console.log("  选择模型:\n");
    console.log("    1. qwen-plus-latest   (推荐，均衡)");
    console.log("    2. qwen-turbo-latest  (快速，便宜)");
    console.log("    3. qwen-max-latest    (最强，贵)\n");
    const modelChoice = (await ask("  模型 [1]: ")) || "1";
    const models: Record<string, string> = {
      "1": preset.name,
      "2": "qwen-turbo-latest",
      "3": "qwen-max-latest",
    };
    modelName = models[modelChoice] || preset.name;
    modelBaseURL = preset.baseURL;
    apiKeyPlaceholder = "${DASHSCOPE_API_KEY}";

    const apiKey = await ask(
      "\n  DashScope API Key (留空则从环境变量 DASHSCOPE_API_KEY 读取): ",
    );
    if (apiKey) envUpdates.DASHSCOPE_API_KEY = apiKey;
  }

  const contextWindowStr = await ask("\n  上下文窗口 tokens [1000000]: ");
  const contextWindow = parseInt(contextWindowStr, 10) || 1_000_000;

  const hasFeishuCreds = Boolean(
    process.env.FEISHU_APP_ID && process.env.FEISHU_APP_SECRET,
  );
  const feishuAnswer = (
    await ask(
      `\n  启用飞书 Channel? (${hasFeishuCreds ? "Y/n" : "y/N"}): `,
    )
  )
    .trim()
    .toLowerCase();
  const enableFeishu = feishuAnswer
    ? feishuAnswer === "y"
    : hasFeishuCreds;
  if (enableFeishu) {
    const feishuAppId = await ask(
      "  飞书 App ID (留空沿用环境变量 FEISHU_APP_ID): ",
    );
    const feishuAppSecret = await ask(
      "  飞书 App Secret (留空沿用环境变量 FEISHU_APP_SECRET): ",
    );
    if (feishuAppId) envUpdates.FEISHU_APP_ID = feishuAppId;
    if (feishuAppSecret) envUpdates.FEISHU_APP_SECRET = feishuAppSecret;
  }

  const enableRag =
    (
      await ask(
        "\n  启用 RAG 知识库? (y/N，默认关闭；启用后会调用收费的 DashScope Embedding): ",
      )
    ).toLowerCase() === "y";
  let ragConfig: SuperAgentConfig["rag"] = {
    enabled: false,
    docsDir: "docs",
    embeddingApiKey: "",
    autoIngest: false,
  };
  if (enableRag) {
    if (provider !== "dashscope") {
      const dashscopeKey = await ask(
        "  DashScope Embedding API Key (留空则从环境变量 DASHSCOPE_API_KEY 读取): ",
      );
      if (dashscopeKey) envUpdates.DASHSCOPE_API_KEY = dashscopeKey;
    }
    const docsDir = (await ask("  文档目录 [docs]: ")) || "docs";
    const autoIngest =
      (await ask("  启动时自动导入文档? (y/N): ")).toLowerCase() === "y";
    ragConfig = {
      enabled: true,
      docsDir,
      embeddingApiKey: "${DASHSCOPE_API_KEY}",
      autoIngest,
    };
  }

  const concurrentStr = await ask("\n  子 Agent 最大并发数 [3]: ");
  const maxConcurrent = parseInt(concurrentStr, 10) || 3;

  const config: SuperAgentConfig = {
    version: "1.0",
    model: {
      provider,
      name: modelName,
      baseURL: modelBaseURL,
      apiKey: apiKeyPlaceholder,
      contextWindow,
    },
    plugins: [{ name: "supabase", enabled: false, config: {} }],
    channels: {
      feishu: {
        enabled: enableFeishu,
        appId: enableFeishu ? "${FEISHU_APP_ID}" : "",
        appSecret: enableFeishu ? "${FEISHU_APP_SECRET}" : "",
      },
    },
    agents: { maxSpawnDepth: 1, maxConcurrent, defaultTimeout: 60000 },
    security: { defaultRole: "owner", auditLog: true, bashTimestamp: true },
    memory: { dataDir: "." },
    rag: ragConfig,
    cron: { enabled: true, dataDir: "." },
    session: { id: "default" },
    usage: { trackingFile: ".usage/today.jsonl" },
  };

  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
  console.log(`\n  ✓ ${CONFIG_FILE} 已生成`);

  if (Object.keys(envUpdates).length > 0) {
    updateEnvFile(envUpdates);
    console.log("  ✓ .env 已更新（密钥通过 ${ENV} 占位符在运行时注入）");
  }

  console.log("\n  启动 Agent: pnpm start\n");
  rl.close();
}
