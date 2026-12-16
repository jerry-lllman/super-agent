# 零成本使用 RAG 指南

> 本项目 RAG 已改为配置驱动：`super-agent.config.json` 的 `rag.enabled` 默认为 `false`，`rag.autoIngest` 默认为 `false`，避免启动时静默调用阿里云 DashScope Embedding API（`text-embedding-v3`，收费）。`src/rag/` 核心代码完整保留，入口初始化在 `src/main.ts`。
>
> 本文说明如何在**不花钱**的前提下启用本项目的 RAG 能力，或选择更适合 Agent Harness 的零成本替代方案。

---

## 一、4 种零成本方案对比

| 方案 | 原理 | 改动量 | 适用场景 | 优缺点 |
| :--- | :--- | :--- | :--- | :--- |
| **方案 1：本地 Ollama（推荐）** | 本地运行开源 Embedding 模型，暴露兼容 OpenAI 的 HTTP 接口 | 极小（替换 `embedFn` + 改维度） | 需要完整跑通本项目的向量 + FTS5 混合检索 | 免费、离线、隐私安全、中文效果好；需本机安装 Ollama |
| **方案 2：Node 进程内 ONNX** | 用 `@huggingface/transformers` 在 Node 中直接加载轻量模型 | 小（替换 `embedFn` + 改维度） | 不想额外启动 Ollama 服务，希望开箱即用 | 零外部进程、免费；首次运行需下载 50~150MB 权重，CPU 计算略慢 |
| **方案 3：纯 SQLite FTS5 / BM25** | 去掉向量召回，只用关键词倒排索引与 BM25 排序 | 极小 | 只需要关键词精确检索，不想装任何模型 | 零模型、毫秒级；无法解决「字面不同但意思相近」的语义鸿沟 |
| **方案 4：不用 RAG（Agentic Search）** | 直接用内置 `glob` + `grep` + `read_file` 按需检索 | **零改动（当前默认）** | 本地代码仓库、几十上百份 Markdown 文档 | Claude Code / DeepSeek Harness 同款路线，零索引维护；不适合海量 PDF 或上万份文档 |

---

## 二、方案 1：本地 Ollama 跑免费 Embedding（最推荐）

本项目已把 Embedding 抽象为统一的 `EmbeddingFn = (texts: string[]) => Promise<number[][]>`（见 `src/rag/embedder.ts`），切换成本最低。

### 第 1 步：安装 Ollama 并拉取开源 Embedding 模型

推荐中文场景用 `bge-m3`（1024 维，中英文效果均衡），轻量场景可用 `nomic-embed-text`（768 维）：

```bash
# macOS 安装示例（其他系统见 https://ollama.com）
brew install ollama

# 启动 Ollama 服务（默认监听 http://127.0.0.1:11434）
ollama serve

# 拉取中文效果优秀的开源向量模型（约 1.2GB）
ollama pull bge-m3
```

### 第 2 步：在 `src/rag/embedder.ts` 中新增 `createOllamaEmbedder`

```ts
// src/rag/embedder.ts
export function createOllamaEmbedder(
  model: string = "bge-m3",
  baseUrl: string = "http://127.0.0.1:11434",
): EmbeddingFn {
  return async (texts: string[]) => {
    const resp = await fetch(`${baseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: texts }),
    });
    if (!resp.ok) {
      throw new Error(
        `Ollama Embedding error: ${resp.status} ${await resp.text()}`,
      );
    }
    const data = (await resp.json()) as { embeddings: number[][] };
    return data.embeddings;
  };
}
```

### 第 3 步：同步向量维度并重建 `knowledge.db`（避坑重点）

原代码为阿里云 `text-embedding-v3` 写死了 **128 维**，切换模型后必须同步修改两处，否则写入 `sqlite-vec` 会报错：

1. `src/rag/embedder.ts` 顶部：
   ```ts
   const DIMS = 1024; // bge-m3 为 1024；若用 nomic-embed-text 改为 768
   ```
2. `src/rag/sqlite-store.ts` 建表语句（`chunks_vec`）：
   ```sql
   CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
     id TEXT PRIMARY KEY,
     embedding FLOAT[1024]
   );
   ```
3. **删除旧数据库文件**（不同模型的向量空间不兼容，不能混用）：
   ```bash
   rm -f knowledge.db
   ```

### 第 4 步：在配置中启用 RAG 并替换 `embedFn`

在 `super-agent.config.json` 中开启 RAG（默认关闭）：

```json
{
  "rag": {
    "enabled": true,
    "docsDir": "docs",
    "embeddingApiKey": "${DASHSCOPE_API_KEY}",
    "autoIngest": false
  }
}
```

`src/main.ts` 默认使用 DashScope Embedder；若按本指南改用本地 Embedder，将其中的 `embedFn = createDashScopeEmbedder(config.rag.embeddingApiKey);` 替换为：

```ts
embedFn = createOllamaEmbedder("bge-m3");
```

并移除对 `rag.embeddingApiKey` 的必填校验。

---

## 三、方案 2：Node 进程内直接跑 ONNX 小模型（无需装 Ollama）

如果希望项目独立运行、不依赖外部服务，可以用 Hugging Face 官方 JS 运行时直接加载轻量中文模型 `Xenova/bge-small-zh-v1.5`（512 维，约 90MB）。

```bash
pnpm add @huggingface/transformers
```

在 `src/rag/embedder.ts` 中新增：

```ts
import { pipeline } from "@huggingface/transformers";

export function createLocalOnnxEmbedder(
  model: string = "Xenova/bge-small-zh-v1.5",
): EmbeddingFn {
  let extractorPromise: Promise<any> | null = null;
  const getExtractor = () => {
    extractorPromise ??= pipeline("feature-extraction", model);
    return extractorPromise;
  };

  return async (texts: string[]) => {
    const extractor = await getExtractor();
    const results: number[][] = [];
    for (const text of texts) {
      const output = await extractor(text, { pooling: "mean", normalize: true });
      results.push(Array.from(output.data as Float32Array));
    }
    return results;
  };
}
```

> 同样记得把 `DIMS` 和 `chunks_vec` 的 `FLOAT[...]` 改为 `512`，并删除旧的 `knowledge.db`。
> 国内网络首次拉取模型较慢时，可设置环境变量 `HF_ENDPOINT=https://hf-mirror.com`。

---

## 四、方案 3：纯关键词检索（彻底零模型）

如果只需要快速查文档里的确切术语、接口名、错误码，完全可以去掉向量计算：

- `src/rag/sqlite-store.ts` 里已经内置了基于 SQLite FTS5 的 `keywordSearch(query, topK)`；
- 或者参考本项目记忆模块 `src/memory/search.ts` 里的纯 TypeScript 中英文 BM25 实现（中文按字/双字切词，解决 SQLite 默认 FTS5 对中文分词较弱的问题）。

启用方式：在 `src/tools/rag-tools.ts` 中去掉 `embed(...)` 调用，`rag_search` 直接调用 `vectorStore.keywordSearch(query, topK)` 即可，零外部依赖、零显存/内存开销。

---

## 五、方案 4：Agentic Search（不建索引，默认已可用）

像 **Claude Code**、**DeepSeek Harness（DSH）** 等主流 Agent Harness，在核心运行时里**并不内置向量 RAG**，而是直接把以下工具交给模型按需探索：

- `glob`：按路径模式定位文档或源码文件
- `grep`：用正则/关键词定位行号
- `read_file`：按行精读上下文

本项目已在 `src/tools/index.ts` 中默认挂载这套工具，因此**当前停用 RAG 后，Agent 依然可以直接检索本地代码和 `docs/` 目录下的 Markdown 文档**。

> 建议：后续如果把项目打造成通用 Agent Harness，保持核心轻量即可；真遇到成千上万篇文档或需要解析大量 PDF/Word 时，再通过本项目已有的 MCP 能力挂载一个独立的本地 RAG MCP Server（例如 `dsh-localrag` 思路），实现能力解耦与零成本复用。

---

## 六、恢复自动导入时的一个小优化建议

原入口在启动时会每次全量遍历 `docs/*.md` 重新切片和计算向量。现在默认不自动导入，只有配置 `rag.autoIngest: true` 才会导入 `rag.docsDir` 下的 Markdown，避免隐式计费。哪怕切到了本地零成本模型，文档多了也会拖慢启动速度，建议二选一：

1. **按需手动导入**：保持 `rag.autoIngest: false`，只在需要时用 `ingest <path>` 命令导入；
2. **增量检查**：在 `chunks` 表中记录文件修改时间（`mtimeMs`）或内容哈希，只对新增/改动过的文件重新计算 Embedding。

