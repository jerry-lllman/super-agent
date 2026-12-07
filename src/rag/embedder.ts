const DIMS = 128;

export type EmbeddingFn = (texts: string[]) => Promise<number[][]>;

/**
 * 这里使用阿里云的 text-embedding-v3 生成向量
 * 生产环境还有一些其它推荐的 embedding 模型：
 *
 * OpenAI text-embedding-3-small（快速上手）
 * Gemini Embedding 2（全能型，文本、图片、音频、视频都支持）
 * Voyage-3-large（代码场景适用）
 *
 */
export function createDashScopeEmbedder(apiKey: string): EmbeddingFn {
  return async (texts: string[]) => {
    const resp = await fetch(
      "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "text-embedding-v3",
          input: texts,
          dimensions: DIMS,
        }),
      },
    );
    if (!resp.ok) {
      throw new Error(
        `Embedding API error: ${resp.status} ${await resp.text()}`,
      );
    }
    const data = (await resp.json()) as any;
    return data.data.map((d: any) => d.embedding as number[]);
  };
}

const embedCache = new Map<string, number[]>();

export async function embed(
  fn: EmbeddingFn,
  texts: string[],
): Promise<number[][]> {
  const results: number[][] = new Array(texts.length);
  const uncached: { idx: number; text: string }[] = [];

  for (let i = 0; i < texts.length; i++) {
    const cached = embedCache.get(texts[i]);
    if (cached) {
      results[i] = cached;
    } else {
      uncached.push({ idx: i, text: texts[i] });
    }
  }

  if (uncached.length > 0) {
    // START: DashScope 单次请求最多 10 条，需分批
    const BATCH_SIZE = 10;
    const vectors: number[][] = [];
    for (let i = 0; i < uncached.length; i += BATCH_SIZE) {
      const batch = uncached.slice(i, i + BATCH_SIZE).map((u) => u.text);
      vectors.push(...(await fn(batch)));
    }
    // END: DashScope 单次请求最多 10 条，需分批
    for (let i = 0; i < uncached.length; i++) {
      results[uncached[i].idx] = vectors[i];
      embedCache.set(uncached[i].text, vectors[i]);
    }
  }

  return results;
}

// 用于比较两个向量"有多像"的标准方法——两个向量方向越接近，值越接近 1
// 生产环境用 sqlite-vec 的 vec_distance_cosine
// OpenClaw 在 sqlite-vec 加载失败时也是 fallback 到这种纯 JS cosine similarity 方案。
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0,
    normA = 0,
    normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB) || 1);
}

export { DIMS };
