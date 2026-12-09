# 依赖瘦身与 RAG 剥离指南

> 停用内置 RAG 并把 `super-agent` 定位为轻量 Agent Harness 后，可以卸载仅服务于本地向量库的原生依赖，大幅降低跨平台安装与 Node 版本升级时的编译踩坑概率。

---

## 一、`package.json` 依赖逐项盘点

| 依赖包 | 当前引用位置 | 是否可卸载 | 说明 |
| :--- | :--- | :--- | :--- |
| `better-sqlite3` | 仅 `src/rag/sqlite-store.ts` | **建议卸载** | 原生 C++ 插件，依赖 node-gyp / 预编译二进制，换 Node 版本最容易报错 |
| `sqlite-vec` | 仅 `src/rag/sqlite-store.ts` | **建议卸载** | 各平台原生扩展（`.dylib`/`.so`/`.dll`），不跑本地 SQLite 向量库时无用途 |
| `fast-glob` | 仅 `src/tools/search-tools.ts` (`globTool`) | **按需卸载** | 若按 [tool-upgrades.md](./tool-upgrades.md) 将 `glob` 改走 `@vscode/ripgrep` (`rg --files`)，可一并卸载；否则保留 |
| `@vscode/ripgrep` | 尚未安装 | **建议新增** | 替代手写递归 `grep`（以及可选替代 `fast-glob`），零编译、毫秒级搜索 |
| `turndown` + `@types/turndown` | `src/tools/web-search.ts` (`webFetchTool`) | **保留** | 将抓取的网页 HTML 转为干净 Markdown，Harness 查外部文档很实用 |
| `ai` / `@ai-sdk/deepseek` / `@ai-sdk/openai` | `src/index.ts`、`src/agent/loop.ts` 等 | **保留** | 核心 LLM 调用与多 Provider 适配 |
| `@modelcontextprotocol/sdk` | `src/tools/mcp-client-official.ts` | **保留** | MCP 扩展口（后续接入独立 RAG MCP Server 或企业工具的核心） |
| `dotenv` | `src/index.ts` | **保留** | 加载 `.env` 环境变量 |

---

## 二、卸载原生依赖前必须处理的 3 处联动点

如果直接执行 `pnpm remove better-sqlite3 sqlite-vec`，**`tsc --noEmit` 会报错**，因为目前还有以下残留引用：

1. **`src/commands/index.ts`**：顶部仍保留 `import { VectorStore } from "../rag/store"` 与 `import { SqliteVectorStore } from "../rag/sqlite-store"`。
2. **`src/context/prompt-pipes.ts`**：顶部导入了 `SqliteVectorStore` 并导出了 `ragContext`。
3. **`pnpm-workspace.yaml`**：
   ```yaml
   onlyBuiltDependencies:
     - better-sqlite3
   ```
   卸载 `better-sqlite3` 后，该文件可同步清理或移除。

---

## 三、两种落地方式（二选一）

### 方式 A：彻底剥离 RAG，仓库最干净（推荐用于纯 Agent Harness）

适合已经学完教程、打算长期迭代成个人/团队 Harness 的场景：

1. 卸载依赖：
   ```bash
   pnpm remove better-sqlite3 sqlite-vec
   # 若 glob 已迁移至 @vscode/ripgrep，可一并卸载：
   # pnpm remove fast-glob
   ```
2. 删除或归档代码（Git 历史里随时可找回，也可整体挪到 `examples/rag/` 仅作参考）：
   - `src/rag/`
   - `src/tools/rag-tools.ts`
   - `src/commands/rag.ts`
   - 本地产物 `knowledge.db`（如有）
3. 清理残留引用：
   - 删除 `src/index.ts` 中注释掉的 RAG 代码块；
   - 删除 `src/commands/index.ts` 的 `VectorStore` / `SqliteVectorStore` 导入与 `vectorStore?` 字段；
   - 删除 `src/context/prompt-pipes.ts` 中的 `ragContext`；
   - 清理 `pnpm-workspace.yaml` 里的 `better-sqlite3`。

### 方式 B：卸载依赖但保留 `src/rag/` 源码供随时查阅

适合既想卸载原生包、又想把 RAG 代码留在当前工作区对照学习的场景：

1. 卸载依赖：
   ```bash
   pnpm remove better-sqlite3 sqlite-vec
   ```
2. 注释残留引用（并写明恢复前需重装依赖）：
   - `src/commands/index.ts`：注释 `VectorStore`、`SqliteVectorStore` 导入和 `vectorStore?` 字段；
   - `src/context/prompt-pipes.ts`：注释 `SqliteVectorStore` 导入和 `ragContext` 函数；
   - `pnpm-workspace.yaml`：注释或移除 `- better-sqlite3`。
3. 在 `tsconfig.json` 中排除未启用的 RAG 文件，避免类型检查报错：
   ```json
   {
     "include": ["src"],
     "exclude": [
       "src/rag",
       "src/tools/rag-tools.ts",
       "src/commands/rag.ts"
     ]
   }
   ```
4. 在 `src/rag/sqlite-store.ts` 顶部加注释提醒恢复命令：
   ```ts
   // [已卸载原生依赖] 如需恢复本地 SQLite RAG，请先执行：
   //   pnpm add better-sqlite3 sqlite-vec
   // 并移除 tsconfig.json 中的对应 exclude，零成本 Embedding 方案见 docs/zero-cost-rag.md
   ```

---

## 四、验证清单

完成卸载与清理后，按顺序运行以下检查确认无回归：

```bash
# 1. 类型检查通过（不含外部 node_modules 声明差异）
pnpm exec tsc --noEmit --skipLibCheck

# 2. 现有单测通过
pnpm tsx --test src/context/defense.spec.ts

# 3. 无 DASHSCOPE_API_KEY 时默认 DeepSeek 入口正常启动与退出
echo "exit" | DASHSCOPE_API_KEY="" GITHUB_PERSONAL_ACCESS_TOKEN="" pnpm start
```
