# Agent Harness 改造最佳实践

> 本目录整理将 `super-agent` 从教学原型演进为轻量、生产可用的 **Agent Harness**（对标 Claude Code / DeepSeek Harness）的工程改造方案，按主题拆分为不同文档，方便按阶段逐步落地。

---

## 文档导航

| 文档 | 类型 | 核心内容 |
| :--- | :--- | :--- |
| [tool-upgrades.md](./tool-upgrades.md) | 工具改造规范 | `read_file` / `grep` / `glob` / `bash` / `write_file` / `edit_file` 从演示版升级到生产级 Agentic Search 的具体方案 |
| [dependency-cleanup.md](./dependency-cleanup.md) | 依赖治理指南 | `package.json` 依赖逐项盘点、`better-sqlite3` / `sqlite-vec` / `fast-glob` 卸载与防编译报错处理 |
| [architecture-best-practices.md](./architecture-best-practices.md) | 架构与工程规范 | LLM 与 RAG 配置解耦、零静默计费、工具结果落盘（Spill）、上下文压缩接入与高危命令护栏 |
| [pluginization.md](./pluginization.md) | 插件化方案 | Tool 与 Cron Handler 的插件注册、生命周期、动态发现、版本与权限边界 |
| [../zero-cost-rag.md](../zero-cost-rag.md) | 专题方案 | 当确实需要私有文档/PDF 语义检索时的 4 种零成本 RAG 实现（Ollama / 本地 ONNX / FTS5 / Agentic Search） |

---

## 核心理念：为什么要这样做？

像 **Claude Code**、**DeepSeek Harness（DSH）** 这类现代 Coding Agent Harness，有三条非常一致的设计共识：

1. **核心做薄**：Harness 运行时只内置最高频、最可靠的基础能力——**文件读写、毫秒级本地搜索、Shell 执行、会话持久化、上下文管理、MCP/Skill 扩展口**。
2. **检索分层，不绑死付费向量库**：
   - 本地代码与几十上百篇 Markdown 文档 → 靠 `glob` + `grep`（`ripgrep`）+ `read_file` 按需精准探索（**Agentic Search**，0 Embedding 费用、0 索引过期问题）；
   - 跨会话长期记忆 → 靠本地 BM25 / 词法排序（本项目 `src/memory/search.ts` 已实现）；
   - 海量文档库 / PDF / 企业知识库 → 通过 **MCP Server 或可选插件** 接入，而不是硬编码进核心运行时。
3. **显式触发、零静默计费**：启动阶段只做本地读盘，绝不自动调用外部收费 API。

---

## 推荐落地顺序

按「投入产出比」从高到低分三个阶段推进：

1. **阶段一：升级基础工具（收益最大，详见 [tool-upgrades.md](./tool-upgrades.md)）**
   - 改造 `read_file`（行号 + `offset/limit` + 调大 `maxResultChars`）
   - 引入 `@vscode/ripgrep` 重写 `grep` 与 `glob`
2. **阶段二：依赖瘦身与配置清理（详见 [dependency-cleanup.md](./dependency-cleanup.md)）**
   - 卸载原生依赖 `better-sqlite3`、`sqlite-vec`（若 `glob` 改走 `rg --files`，可一并卸载 `fast-glob`）
   - 清理残留类型引用与 `pnpm-workspace.yaml` / `tsconfig.json`
3. **阶段三：运行时与工程体验打磨（详见 [architecture-best-practices.md](./architecture-best-practices.md)）**
   - `bash` 改异步 `spawn` + 尾部截断；`write_file` 自动建目录
   - 接上已有的 `src/context/compressor.ts` 上下文压缩与大结果落盘（Spill）
   - 拆分 `LLM_PROVIDER` 与 `RAG_PROVIDER` 工厂配置，并加上工作区路径/危险命令护栏

> 插件化（Tool + Cron Handler）是横跨阶段二、三的工程能力：先把注册、生命周期和回滚做对，再考虑动态发现与版本约束，详见 [pluginization.md](./pluginization.md)。

