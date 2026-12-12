# Agent Harness 插件化方案：Tool 与 Cron Handler

> 目标：让团队同学把能力写成插件，宿主只负责加载、注册、生命周期和权限边界。
>
> 插件既能给 Agent 提供工具（Tool），也能给 Cron 提供零 token 的本地执行器（Handler）。
>
> 本文是改造方案，不代表当前代码已经全部落地；当前 `random-quote` 仍是演示实现，用来验证 handler 分支。

---

## 一、现状与问题

### 1.1 插件只能扩展 Tool

当前插件协议在 `src/plugins/types.ts`：

```ts
export interface PluginApi {
  registerTools(tools: ToolDefinition[]): void;
  getConfig(): PluginConfig;
  log(message: string): void;
}
```

`PluginManager.load()` 会调用 `definition.activate(api)`，插件通过 `registerTools` 把工具注册进 `ToolRegistry`，工具名会被加上 `${plugin.name}__` 前缀，例如 `supabase__query`。

这条链路是通的，但它只覆盖“Agent 在对话中调用工具”，不覆盖“Cron 在后台按计划执行任务”。

### 1.2 Cron handler 还是硬编码演示

当前 `src/cron/service.ts` 的 `runPayload()`：

```ts
if (payload.type === "handler") {
  if (payload.handler === "random-quote") {
    return QUOTES[Math.floor(Math.random() * QUOTES.length)];
  }
  return `[handler] ${payload.handler} —— handler 类型需要通过插件注册`;
}
```

问题不在 `random-quote` 本身，而在：

- 没有 handler 注册表，无法按名字查表；
- 没有插件注册 handler 的 API；
- 未知 handler 返回占位字符串，还会被记成 `success`；
- `random-quote` 是唯一实现，看起来像“演示专用”，但类型设计其实是通用扩展点。

### 1.3 缺少的工程能力

- **动态发现**：`availablePlugins` 写死在 `src/index.ts`，新增插件要改入口文件。
- **版本约束**：只检查同名插件是否已加载，不检查宿主/插件版本兼容性。
- **权限边界**：插件是进程内代码，`activate` 和 handler 都有完整 Node 权限，没有沙箱。
- **可观测性**：插件注册了哪些 tool、哪些 handler，目前没有统一清单。
- **测试**：没有 handler registry、插件生命周期、卸载回滚的测试。

---

## 二、目标模型

把插件看成一组**能力声明 + 生命周期**：

```ts
export interface PluginDefinition {
  name: string;
  version: string;
  description: string;
  config?: PluginConfig;
  activate(api: PluginApi): Promise<void> | void;
  destroy?(): Promise<void> | void;
}
```

插件可以注册两类能力：

| 能力 | 消费者 | 注册入口 | 命名 |
| :--- | :--- | :--- | :--- |
| Tool | Agent 对话 | `api.registerTools()` | `${plugin}__${tool}` |
| Cron Handler | Cron 调度器 | `api.registerCronHandlers()` | `${plugin}__${handler}` |

宿主侧职责：

- `PluginManager`：加载/卸载插件、调用 `activate`/`destroy`、回滚失败注册。
- `ToolRegistry`：保存工具，供 `agentLoop` 转成 AI SDK tools。
- `CronService`：保存 handler，供定时任务按名字调度。
- `cron_manage` 工具：让模型能创建/查看/校验 handler 任务。

核心原则：**插件只负责“提供能力”，宿主负责“注册、查找、执行、卸载”**。不要让插件直接操作 `CronService` 的内部 Map，也不要把 handler 写死在 `runPayload` 里。

---

## 三、Cron Handler 设计

### 3.1 类型定义

建议放在 `src/cron/types.ts`：

```ts
export interface CronHandlerContext {
  job: CronJobConfig;
  signal: AbortSignal;
}

export type CronHandler = (
  ctx: CronHandlerContext,
) => Promise<string> | string;

export interface CronHandlerDefinition {
  name: string;
  description?: string;
  run: CronHandler;
}
```

约定：

- `run` 返回一段简短的人类可读结果，写入 `.cron/logs.jsonl` 并通知终端。
- 失败时直接 `throw`，不要返回 `"失败"` 字符串；`executeJob` 会把它记成 `error`。
- 耗时操作（HTTP、数据库）应尊重 `signal`，超时后尽快退出。
- handler 内部不要调用 LLM；需要模型判断时，创建 agent 类型任务。

### 3.2 Handler Registry

新增 `src/cron/handlers.ts`：

```ts
export class CronHandlerRegistry {
  private handlers = new Map<string, CronHandlerDefinition>();

  register(def: CronHandlerDefinition): void {
    if (this.handlers.has(def.name)) {
      throw new Error(`handler 已注册: ${def.name}`);
    }
    this.handlers.set(def.name, def);
  }

  unregister(name: string): boolean {
    return this.handlers.delete(name);
  }

  get(name: string): CronHandlerDefinition | undefined {
    return this.handlers.get(name);
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  list(): CronHandlerDefinition[] {
    return [...this.handlers.values()];
  }
}
```

重复注册必须报错，避免两个插件静默覆盖同一个任务名。

### 3.3 CronService 改造

`JobPayload` 保持两种类型（当前已经是）：

```ts
export type JobPayload =
  | { type: "agent"; prompt: string }
  | { type: "handler"; handler: string };
```

`CronService` 增加：

```ts
registerHandler(def: CronHandlerDefinition): void;
unregisterHandler(name: string): boolean;
hasHandler(name: string): boolean;
listHandlers(): CronHandlerDefinition[];
```

`add()` 创建任务时校验：

```ts
if (config.payload.type === "handler" && !this.hasHandler(config.payload.handler)) {
  throw new Error(`handler 未注册: ${config.payload.handler}`);
}
```

`runPayload()` 改为查表：

```ts
if (payload.type === "handler") {
  const def = this.handlers.get(payload.handler);
  if (!def) throw new Error(`handler 未注册: ${payload.handler}`);
  return this.runHandler(def, job, timeout); // job 由 executeJob 传入
}
```

`runHandler()` 负责超时与结果归一化：

```ts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeout);

try {
  const result = await Promise.race([
    Promise.resolve(def.run({ job, signal: controller.signal })),
    new Promise<never>((_, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error("handler timeout")),
        { once: true },
      );
    }),
  ]);
  return typeof result === "string" ? result : String(result ?? "");
} finally {
  clearTimeout(timer);
}
```

注意：`AbortController` 只能通知 handler 退出，不能强杀同步阻塞代码；handler 作者要自己尊重 `signal`。

### 3.4 PluginApi 扩展

```ts
export interface PluginApi {
  registerTools(tools: ToolDefinition[]): void;
  registerCronHandlers(handlers: CronHandlerDefinition[]): void;
  getConfig(): PluginConfig;
  log(message: string): void;
}
```

`PluginManager` 注册时统一加前缀：

```ts
api.registerCronHandlers = (handlers) => {
  for (const def of handlers) {
    const fullName = `${definition.name}__${def.name}`;
    this.cronService.registerHandler({ ...def, name: fullName });
    registeredHandlers.push(fullName);
  }
};
```

这样：

- `usage-report` 插件注册 `report`，实际名字是 `usage-report__report`；
- 不同插件不会撞名；
- 任务 JSON 里保存的是稳定字符串，重启后仍能按名字查表。

### 3.5 生命周期与回滚

`PluginManager.load()` 推荐流程：

1. 检查同名插件是否已加载；
2. 调用 `definition.activate(api)`；
3. 记录本次注册的 tools / handlers；
4. 如果 `activate` 抛错，**回滚**已注册的 tools 和 handlers，再抛出；
5. 成功后写入 `this.plugins`。

`unload()`：

1. 调用 `definition.destroy()`；
2. 从 `ToolRegistry` 移除本次插件注册的工具；
3. 从 `CronService` 移除本次插件注册的 handler；
4. 从 `this.plugins` 删除。

**卸载不会删除引用该 handler 的任务。** 任务会开始报 `handler 未注册`，直到插件重新加载。建议 `unload` 时扫描 `cronService.list()` 并打印警告：

```text
[plugins] 卸载 usage-report：有 1 个任务引用 usage-report__report，重新加载前会执行失败
```

### 3.6 工具侧 `cron_manage`

参数增加：

```ts
handler: {
  type: "string",
  description:
    "已注册的本地 handler 名称；与 prompt 二选一。可用 action=handlers 查看。",
}
```

`action` 枚举增加 `"handlers"`，用于列出：

```text
usage-report__report — 聚合 .usage/today.jsonl，写入 reports/usage-YYYY-MM-DD.md
```

`add` 校验：

- `prompt` 与 `handler` 必须**恰好二选一**；
- `handler` 必须已注册，否则返回可用清单；
- `prompt` 任务走 agent，`handler` 任务走本地执行。

工具描述要明确边界，避免模型又“顺手”选 handler：

> prompt 适合需要推理/写作的任务；handler 适合已注册的确定性本地任务。除非用户明确要求本地/零 token 执行，否则优先用 prompt。

`/cron` 命令也增加 `/cron handlers`，`/cron list` 显示任务类型：

```text
◉ usage-daily — 用量日报 [55 23 * * *] (scheduled) · handler:usage-report__report
```

---

## 四、示例：usage-report 插件

一个插件同时提供 tool 和 cron handler：

```ts
export const usageReportPlugin: PluginDefinition = {
  name: "usage-report",
  version: "1.0.0",
  description: "生成用量日报：提供手动工具和每日定时任务",

  activate(api) {
    api.registerCronHandlers([
      {
        name: "report",
        description: "聚合 .usage/today.jsonl，写入 reports/usage-YYYY-MM-DD.md",
        run: async ({ job, signal }) => {
          const path = await buildUsageReport(signal);
          return `用量日报已生成：${path}`;
        },
      },
    ]);

    api.registerTools([
      {
        name: "generate",
        description: "立即生成用量日报，返回文件路径",
        parameters: { type: "object", properties: {}, required: [] },
        isConcurrencySafe: false,
        isReadOnly: false,
        execute: async () => buildUsageReport(),
      },
    ]);
  },
};
```

注册到 `availablePlugins` 后：

```text
/plugin load usage-report
```

创建任务：

```json
{
  "id": "usage-daily",
  "name": "用量日报",
  "schedule": "55 23 * * *",
  "scheduleType": "cron",
  "enabled": true,
  "payload": {
    "type": "handler",
    "handler": "usage-report__report"
  },
  "source": "runtime"
}
```

执行结果写入 `.cron/logs.jsonl`，并通知终端：

```text
[cron] √ 用量日报: 用量日报已生成：reports/usage-2026-12-12.md
```

### 适合 handler 的实际场景

| 场景 | 调度 | handler 做什么 | 为什么不用 agent |
| :--- | :--- | :--- | :--- |
| 清理旧会话 | 每天 03:00 | 删除 30 天前的 `.sessions/*.jsonl` | 精确文件操作，零 token，避免模型误删 |
| 用量日报 | 每天 23:55 | 聚合 `.usage/today.jsonl`，写 `reports/usage-*.md` | 纯计算，数字必须准确 |
| 健康检查 | 每 5 分钟 | `fetch` 健康端点，失败抛错/告警 | 高频、低延迟，LLM 挂了也能跑 |
| 日志轮转 | 每天 04:00 | `.cron/logs.jsonl` 超限归档，保留 7 天 | 文件维护，不需要推理 |
| 固定提醒 | 工作日 09:00 | 向飞书 webhook 发固定文本 | 内容固定，LLM 无增益 |
| 插件领域任务 | 每小时 | 用 Supabase 凭据拉新数据，写本地摘要 | 业务逻辑/凭据不能交给模型，SQL 要精确 |

### 什么时候仍然用 agent

- 每日晨报：汇总飞书、GitHub PR、新闻，需要判断重要性；
- 周报洞察：分析会话和用量，给出建议；
- 故障诊断：读日志、提假设、决定下一步查什么；
- 内容生成：文案、邮件、摘要。

混合模式也很实用：**handler 采集，agent 解读**。例如 23:55 的 handler 生成 `reports/usage-2026-12-12.json`，00:05 的 agent 任务读取它，写“本周成本趋势与建议”。

---

## 五、动态发现与版本

### 5.1 当前：入口写死

```ts
const availablePlugins = new Map<string, PluginDefinition>([
  ["supabase", supabasePlugin],
]);
```

新增插件必须改 `src/index.ts`。这不是“注册即用”，而是“改代码 + `/plugin load`”。

### 5.2 阶段一：集中清单

先抽 `src/plugins/builtin.ts`：

```ts
export const builtinPlugins: Record<string, PluginDefinition> = {
  supabase: supabasePlugin,
  "usage-report": usageReportPlugin,
};
```

入口只做：

```ts
const availablePlugins = new Map(Object.entries(builtinPlugins));
```

新增插件只改一个文件，仍是显式白名单，安全、可审查。

### 5.3 阶段二：目录扫描

约定 `src/plugins/*-plugin.ts`，启动时动态 import，校验导出是否满足 `PluginDefinition`：

```text
src/plugins/
  supabase-plugin.ts
  usage-report-plugin.ts
  jira-plugin.ts
```

扫描器要做：

- 只匹配 `*-plugin.ts`，避免误加载 `manager.ts` / `types.ts` / `builtin.ts`；
- 捕获 import 错误，单个插件失败不影响启动；
- 校验 `name`、`version`、`activate`；
- 记录加载来源，便于 `/plugin list` 显示。

风险：动态 import 会执行模块顶层代码；插件必须在 `activate` 之前保持无副作用。

### 5.4 阶段三：npm 包/manifest

如果插件要跨仓库分发，建议增加 manifest：

```ts
export interface PluginManifest {
  name: string;
  version: string;
  description: string;
  engines?: { agent?: string };
  dependencies?: Record<string, string>;
  permissions?: Array<"fs:read" | "fs:write" | "net" | "env">;
  capabilities?: { tools?: boolean; cronHandlers?: boolean };
}
```

加载时检查：

- `engines.agent` 与宿主版本兼容（semver）；
- 依赖是否满足；
- 声明的能力是否被宿主支持；
- 权限是否超出部署策略。

没有版本约束的插件生态，迟早会遇到“升级宿主后插件静默失效”。

---

## 六、权限与信任边界

当前插件是**进程内代码**：

- `activate()` 可以读写任意文件、发网络请求、读环境变量；
- handler 也在同一进程执行；
- `ToolRegistry` 的 role/hook 只约束工具调用，不约束插件初始化代码。

因此：

1. **只加载可信插件**，把插件当成依赖，而不是用户输入。
2. **密钥通过环境变量/`getConfig()` 注入**，不要写进 `jobs.json` 或日志。
3. **handler 不做危险操作时也要最小权限**：HTTP handler 用只读 token；数据库 handler 用只读账号。
4. **未来再考虑隔离**：worker/子进程、权限 manifest、加载时审批。不要在第一阶段就上沙箱，成本高且会拖慢落地。

---

## 七、测试与验收

### 单元测试

- `CronHandlerRegistry`：注册、重复注册报错、查找、删除、列表。
- `CronService.add()`：handler 未注册时拒绝；agent 任务不受影响。
- `CronService.runNow()`：handler 正常返回、抛错、超时。
- `PluginManager`：注册带前缀、`activate` 失败回滚、`unload` 移除 tool/handler。

### 集成测试

1. `/plugin load usage-report`；
2. `cron_manage handlers` 能看到 `usage-report__report`；
3. 创建 handler 任务；
4. `runNow` 执行，检查 `.cron/logs.jsonl`；
5. `/plugin unload usage-report` 后再次执行，应报 `handler 未注册`；
6. 重新加载后恢复。

### 验收标准

- [ ] `cron_manage` 可以创建 `prompt` 或 `handler` 任务，且恰好二选一；
- [ ] 未知 handler 在创建时被拒绝，不会等到执行才失败；
- [ ] handler 任务零 token 执行，结果进入日志和通知；
- [ ] 插件卸载后 handler 被移除，重载后恢复；
- [ ] `random-quote` 不再写死在 `runPayload`，而是作为内置 handler 注册；
- [ ] `/cron handlers` 和 `/plugin list` 能看到注册清单；
- [ ] 测试覆盖注册、执行、超时、回滚、卸载。

---

## 八、落地阶段

### 阶段一：核心 API（不改现有行为）

- 沿用 `JobPayload` 的 `handler` 联合类型；
- 新增 `CronHandlerRegistry`；
- `CronService` 增加注册/查询/执行/超时；
- `PluginApi` 增加 `registerCronHandlers`；
- `PluginManager` 支持 handler 生命周期与回滚；
- `cron_manage` 增加 `handler` 参数和 `handlers` action；
- 把 `random-quote` 从 `runPayload` 的 if 改成注册的内置 handler，保持演示行为。

### 阶段二：示例与可观测性

- 新增 `usage-report` 插件，同时提供 tool 和 handler；
- `/cron handlers`、`/plugin list` 展示注册清单；
- 补测试和文档；
- 评估是否移除 `random-quote`。

### 阶段三：动态发现与版本

- `src/plugins/builtin.ts` 集中清单；
- 目录扫描 `*-plugin.ts`；
- manifest、`engines`、依赖检查；
- 插件加载失败隔离。

### 阶段四：更多能力

- 插件注册命令（`/plugin` 子命令）；
- 插件注册 Channel；
- 插件注册后台服务（start/stop 生命周期）；
- 权限 manifest 与隔离执行。

---

## 九、开放问题

1. **命名前缀**：handler 是否统一 `${plugin}__${handler}`，还是允许插件自定义全名？建议统一前缀，和 tool 保持一致。
2. **卸载策略**：插件卸载时，引用其 handler 的任务是保留并报错，还是自动禁用？建议保留 + 警告，避免静默删任务。
3. **超时语义**：`AbortController` 只能协作取消；同步阻塞 handler 仍会卡住事件循环。是否要求 handler 必须是异步/可中断？
4. **handler 调 agent**：handler 内部是否可以调用 `runAgentPrompt`？建议禁止，保持边界清晰；需要模型时另建 agent 任务。
5. **动态发现的信任模型**：目录扫描是否只允许白名单目录？npm 包是否需要签名/审批？
6. **任务迁移**：`handler` 改名后，旧任务如何迁移？建议提供 `cron_manage rename-handler` 或启动时检测并提示。
7. **描述暴露**：`cron_manage` 的 `handlers` action 是否要把描述全量返回？描述过长会吃上下文，建议截断到 200 字符。

---

## 十、一句话总结

`random-quote` 只是证明 handler 分支能跑通的零 token 冒烟测试；真正要落地的是：

> **插件注册能力，宿主管理生命周期；Tool 给 Agent 用，Handler 给 Cron 用；名字可持久化，执行可回滚，权限有边界。**
