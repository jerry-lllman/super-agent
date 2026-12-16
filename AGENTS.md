# Project Instructions

命令行 AI Agent（TypeScript, ESM），基于 Vercel AI SDK + DeepSeek / DashScope，支持内置工具、延迟工具、GitHub MCP、会话持久化和上下文防线。

## Tech Stack

- Node + TypeScript 6（strict, ESM, `moduleResolution: bundler`），用 `tsx` 直接运行，无构建步骤
- `ai` 7.x（`streamText`）、`@ai-sdk/deepseek`（DeepSeek）、`@ai-sdk/openai`（DashScope 兼容模式 / OpenAI / custom）、`@modelcontextprotocol/sdk`
- 包管理：pnpm 10.12.4

## Build & Run

- Dev（监听）：`pnpm dev`
- Start：`pnpm start`；恢复上次会话：`pnpm start -- --continue`
- 配置：`pnpm run init` 生成 `super-agent.config.json`；配置中的 `${VAR}` 从 `.env` 读取，密钥只放 `.env`
- 默认模型：`dashscope` 的 `qwen-plus-latest`；各 provider 的默认模型与 baseURL 见 `src/config/model-presets.ts`
- 环境变量：`DASHSCOPE_API_KEY`（默认 Qwen / RAG）、`SUPER_AI_API_KEY`（DeepSeek）、`SUPER_AI_API_BASE_URL`（仅当配置中的 `model.baseURL` 使用该占位符时）、`TAVILY_API_KEY`、`SERPER_API_KEY`、`GITHUB_PERSONAL_ACCESS_TOKEN`、`FEISHU_APP_ID`、`FEISHU_APP_SECRET`
- RAG 默认关闭，需在配置中显式开启 `rag.enabled` 并提供 `rag.embeddingApiKey`
- 无 lint、无构建脚本

## Testing

- 仅有 `src/context/defense.spec.ts`，使用 `node:test` + `node:assert/strict`
- 运行（未配置脚本）：`pnpm tsx --test src/context/defense.spec.ts`

## Project Structure

- `src/index.ts`：入口路由，`init` 进入初始化向导，其余启动 `src/main.ts`
- `src/main.ts`：组装模型、ToolRegistry、MCP、PromptBuilder、SessionStore，REPL 循环
- `src/config/`：`schema.ts` 配置结构与默认值、`model-presets.ts` 各 provider 的默认模型与 baseURL、`loader.ts` 加载与 `${ENV}` 替换、`init.ts` 初始化向导
- `src/agent/loop.ts`：单轮 agentLoop（流式、工具调用、重试、MAX_STEPS=15、TOKEN_BUDGET=50000）
- `src/agent/loop-detection.ts`、`retry.ts`：重复调用检测、可重试错误与退避
- `src/tools/`：工具定义；`registry.ts` 管理活跃/延迟工具与 MCP；`index.ts` 导出 `allTools`
- `src/context/`：`prompt-builder.ts`（按 KV Cache 顺序拼接系统提示）、`defense.ts`（截断/预算/TTL 三层防线与 TokenTracker）、`compressor.ts`（压缩，目前未被引用）
- `src/session/store.ts`：`.sessions/<id>.jsonl` 追加写入
- `sample-project/`、`app/`、`skills/`、`docs/`：示例与资料，非运行时代码

## Conventions

- 不做向后兼容：旧字段、旧格式、旧接口直接删除或替换，不保留兼容分支
- 文件名 kebab-case；代码注释和面向用户的日志用中文
- 新工具实现 `ToolDefinition`（含 `isConcurrencySafe`、`isReadOnly`），加入 `src/tools/index.ts` 的 `allTools`
- 本地模块导入混用无扩展名与 `.js` 后缀；沿用所在文件的写法
- DeepSeek 多轮工具调用需关闭 thinking（见 `loop.ts` 的 providerOptions 与 `docs/deepseek-thinking-and-provider-adapter.md`）
- 提交信息：`feat: <英文描述>`
- 不要提交 `.env`、`.sessions/`；根目录的 `gen-image-*.png` 是未跟踪产物
