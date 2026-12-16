# 架构与工程最佳实践

> 除了工具升级和依赖瘦身，把 `super-agent` 演进成长期可维护的 Agent Harness，还需要在**配置解耦、成本控制、上下文治理、执行安全** 4 个维度建立清晰边界。

---

## 一、主模型（LLM）与检索（RAG）配置解耦

### 问题背景

当前 `package.json` 支持：
- `pnpm start`：按 `super-agent.config.json` 的 `model.provider` 选择 DashScope / DeepSeek / OpenAI / custom，默认 DashScope 的 `qwen-plus-latest`；baseURL 随 provider 自动取官方地址，密钥通过 `${ENV}` 从 `.env` 注入
- `pnpm start:gateway`：当配置里的 `model.baseURL` 写成 `${SUPER_AI_API_BASE_URL}` 时，通过 `.env` 指向本机网关

容易踩的坑是把 `DASHSCOPE_API_KEY` 同时作为「Qwen 对话凭据」和「开启阿里云 Embedding」的隐式开关。

### 最佳实践

1. **模型与 RAG 配置分离**：模型 provider 放在 `super-agent.config.json` 的 `model`，RAG 由 `rag.enabled` 显式开关（默认关闭），密钥统一用 `${ENV}` 引用 `.env`，不要用同一个 API Key 隐式开启另一项能力。
2. **Provider 工厂化**：`src/main.ts` 的 `createModel()` 已按 `model.provider` 分发；后续增加 provider 时保持工厂函数独立，避免入口文件堆满 `if / else`。
3. **向量库按模型隔离**：如果支持切换不同 Embedding 模型，应按模型名区分库文件（如 `knowledge.ollama-bge-m3.db`），避免不同维度或向量空间的切片混入同一张表。

---

## 二、零静默计费与增量索引原则

- **启动绝不自动调外部收费 API**：进程启动只允许做本地读盘，不允许自动遍历目录发起 Embedding 或 LLM 请求。
- **索引写入显式触发 + 增量跳过**：若未来启用了 RAG，应记录「文件路径 + 内容哈希 + 模型名」，内容未变化直接跳过；Embedding 缓存应持久化到 SQLite，而不是只存在内存 `Map`（进程重启即失效）。

---

## 三、上下文治理：大结果落盘（Spill）与压缩接入

### 1. 工具超长输出落盘（Spill-to-Disk）

当前截断直接丢弃超长内容，模型拿不到被截掉的信息。Claude Code / DeepSeek Harness 的标准做法是：
- 将完整输出写入 `.sessions/spill/<tool>-<timestamp>.txt`（或系统临时目录）；
- 内联返回头部（`grep`/`glob`）或尾部（`bash`）摘要，并附带一句提示：`完整输出已保存至 <path>，如需查看请用 read_file(offset, limit)`。

### 2. 接入已实现的上下文压缩模块

项目中已有 `src/context/compressor.ts`（含 Layer 1 `microcompact`——清理较早轮次的大体积工具输出，仅保留最近 3 次工具结果，及摘要压缩逻辑），但目前尚未在 `src/agent/loop.ts` 或 `src/main.ts` 中调用。

**建议接入时机**：
- 在 `agentLoop` 每轮调用 `streamText` 前，结合 `src/context/defense.ts` 的 `estimateMessageTokens` 检查 token 占用；
- 超过阈值（如上下文窗口的 70%）时，先执行 `microcompact` 无损释放旧工具输出，仍超限再触发摘要压缩，避免长会话中途因上下文爆炸失败或烧掉大量输入 Token。

---

## 四、执行安全护栏（Sandbox / Approval）

当 Harness 拥有 `write_file`、`edit_file`、`bash` 能力时，最低成本但最关键的 2 道护栏：

1. **工作区边界校验**：在 `file-tools.ts` 中校验 `resolve(path)` 是否位于当前 `process.cwd()` 之内，默认拒绝静默写入工作区外路径（避免模型把文件写到 `$HOME` 或系统目录）。
2. **高危 Shell 命令二次确认**：在 `shell-tools.ts` 中对破坏性/不可逆命令模式（如 `rm -rf`、`git push --force`、`git reset --hard`、`chmod 777` 等）拦截并走 CLI 确认提示，用户确认 `y` 后才执行。

---

## 五、能力扩展原则：核心薄、插件/MCP 外挂

当遇到通用 Harness 不擅长的重型需求时，优先做成 **MCP Server** 或 **Skill** 挂载，而不是塞回 `src/` 核心：

| 需求场景 | 推荐接入方式 | 原因 |
| :--- | :--- | :--- |
| 海量私有文档 / PDF / Zotero 知识库 | 本地 RAG MCP Server（如 Ollama / ONNX） | 零成本且不污染核心依赖 |
| 公司内部知识库（含员工权限过滤） | 对接内网知识库中台 MCP / API | 数据不出内网、复用统一权限与算力 |
| 特定领域固定工作流（发版、查日志、提单） | `skills/` 目录下的 Skill 规范 | 按需加载，平时不占 System Prompt Token |
