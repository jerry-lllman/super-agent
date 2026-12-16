import { z } from "zod";
import { MODEL_PROVIDER_PRESETS, MODEL_PROVIDERS } from "./model-presets";

export const ModelConfigSchema = z
  .object({
    provider: z.enum(MODEL_PROVIDERS).default("dashscope"),
    name: z.string().default(""),
    baseURL: z.string().default(""),
    apiKey: z.string().default(""),
    contextWindow: z.number().int().positive().default(1_000_000),
  })
  .transform((cfg) => {
    // baseURL / name 留空时按 provider 自动补全默认值
    const preset = MODEL_PROVIDER_PRESETS[cfg.provider];
    return {
      ...cfg,
      name: cfg.name || preset.name,
      baseURL: cfg.baseURL || preset.baseURL,
    };
  });

export const PluginConfigSchema = z.object({
  name: z.string(),
  enabled: z.boolean().default(true),
  config: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .default({}),
});

export const FeishuChannelConfigSchema = z.object({
  enabled: z.boolean().default(false),
  appId: z.string().default(""),
  appSecret: z.string().default(""),
});

export const ChannelConfigSchema = z.object({
  feishu: FeishuChannelConfigSchema.prefault({}),
});

export const AgentConfigSchema = z.object({
  maxSpawnDepth: z.number().min(0).max(5).default(1),
  maxConcurrent: z.number().min(1).max(10).default(3),
  defaultTimeout: z.number().default(60000),
});

export const SecurityConfigSchema = z.object({
  defaultRole: z
    .enum(["owner", "collaborator", "guest"])
    .default("owner"),
  auditLog: z.boolean().default(true),
  bashTimestamp: z.boolean().default(true),
});

export const MemoryConfigSchema = z.object({
  dataDir: z.string().default("."),
});

export const RagConfigSchema = z.object({
  // 默认关闭：DashScope Embedding 按量收费，避免启动/检索时产生费用
  enabled: z.boolean().default(false),
  docsDir: z.string().default("docs"),
  embeddingApiKey: z.string().default(""),
  // 开启后仍不会隐式导入文档，只有显式开启才会在启动时导入 docsDir
  autoIngest: z.boolean().default(false),
});

export const CronConfigSchema = z.object({
  enabled: z.boolean().default(true),
  dataDir: z.string().default("."),
});

export const SessionConfigSchema = z.object({
  id: z.string().default("default"),
});

export const UsageConfigSchema = z.object({
  trackingFile: z.string().default(".usage/today.jsonl"),
});

export const SuperAgentConfigSchema = z.object({
  version: z.string().default("1.0"),
  // 注意：Zod 4 中 .default({}) 不会解析嵌套默认值，这里用 .prefault({})
  model: ModelConfigSchema.prefault({}),
  plugins: z.array(PluginConfigSchema).default([]),
  channels: ChannelConfigSchema.prefault({}),
  agents: AgentConfigSchema.prefault({}),
  security: SecurityConfigSchema.prefault({}),
  memory: MemoryConfigSchema.prefault({}),
  rag: RagConfigSchema.prefault({}),
  cron: CronConfigSchema.prefault({}),
  session: SessionConfigSchema.prefault({}),
  usage: UsageConfigSchema.prefault({}),
});

export type SuperAgentConfig = z.infer<typeof SuperAgentConfigSchema>;
