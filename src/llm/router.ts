import { readFileSync } from "node:fs";
import { createDeepSeek } from "@ai-sdk/deepseek";

/** providers.json 中一个服务商的配置 */
export interface ProviderConfig {
  name: string;
  displayName?: string;
  baseURL: string;
  /** 存放 API Key 的环境变量名；网关不需要密钥时可省略 */
  apiKeyEnv?: string;
  models: string[];
}

export interface RouterConfig {
  /** 路由失败后的冷却时间，期间不再选它 */
  cooldownMs?: number;
  providers: ProviderConfig[];
}

/** 一条可用路由 = 服务商 + 模型，按配置顺序即优先级 */
export interface Route {
  key: string;
  label: string;
  baseURL: string;
  modelId: string;
  model: any;
}

/**
 * 模型路由器：按优先级选路由，失败的进入冷却，冷却结束后自动回到优先级更高的路由。
 */
export class ModelRouter {
  private routes: Route[] = [];
  private cooldownUntil = new Map<string, number>();
  private cooldownMs: number;
  private currentKey = "";

  constructor(config: RouterConfig) {
    this.cooldownMs = config.cooldownMs ?? 60_000;
    for (const p of config.providers) {
      const llm = createDeepSeek({
        baseURL: p.baseURL,
        // 网关不校验密钥，但 SDK 要求非空，给个占位值
        apiKey: (p.apiKeyEnv && process.env[p.apiKeyEnv]) || "sk-none",
      });
      for (const modelId of p.models) {
        this.routes.push({
          key: `${p.name}/${modelId}`,
          label: `${p.displayName ?? p.name} · ${modelId}`,
          baseURL: p.baseURL,
          modelId,
          model: llm(modelId),
        });
      }
    }
    if (this.routes.length === 0) throw new Error("providers.json 里没有可用的模型");
    this.currentKey = this.routes[0].key;
  }

  static fromFile(path: string): ModelRouter {
    return new ModelRouter(JSON.parse(readFileSync(path, "utf8")) as RouterConfig);
  }

  /** 每轮对话开始时调用：选优先级最高且未冷却的路由 */
  pick(): Route {
    const now = Date.now();
    const healthy = this.routes.find((r) => (this.cooldownUntil.get(r.key) ?? 0) <= now);
    // 全部在冷却时，选冷却最早结束的，总比直接失败强
    const chosen =
      healthy ??
      [...this.routes].sort(
        (a, b) => (this.cooldownUntil.get(a.key) ?? 0) - (this.cooldownUntil.get(b.key) ?? 0),
      )[0];
    this.currentKey = chosen.key;
    return chosen;
  }

  get current(): Route {
    return this.routes.find((r) => r.key === this.currentKey)!;
  }

  /** 是否还有别的路由可以切换 */
  hasAlternative(): boolean {
    const now = Date.now();
    return this.routes.some(
      (r) => r.key !== this.currentKey && (this.cooldownUntil.get(r.key) ?? 0) <= now,
    );
  }

  /** 把当前路由标记为故障并切到下一个；没有可切的返回 null */
  failover(): Route | null {
    this.cooldownUntil.set(this.currentKey, Date.now() + this.cooldownMs);
    const now = Date.now();
    const next = this.routes.find((r) => (this.cooldownUntil.get(r.key) ?? 0) <= now);
    if (!next) return null;
    this.currentKey = next.key;
    return next;
  }

  list(): Array<{ label: string; current: boolean; coolingSeconds: number }> {
    const now = Date.now();
    return this.routes.map((r) => ({
      label: r.label,
      current: r.key === this.currentKey,
      coolingSeconds: Math.max(0, Math.ceil(((this.cooldownUntil.get(r.key) ?? 0) - now) / 1000)),
    }));
  }
}
