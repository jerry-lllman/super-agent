import { MemoryStore } from "../memory/store";
import { SqliteVectorStore } from "../rag/sqlite-store";

export function memoryContext(memoryStore: MemoryStore) {
  return () => memoryStore.buildPromptSection();
}

export function ragContext(vectorStore: SqliteVectorStore) {
  return () => {
    const size = vectorStore.size();
    if (size === 0) return null;
    const sources = vectorStore.sources();
    return `[知识库] 已导入 ${size} 个文档片段（来源: ${sources.join(", ")}）。使用 rag_search 工具搜索知识库。`;
  };
}
