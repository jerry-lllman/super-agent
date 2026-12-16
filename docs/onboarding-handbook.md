# Super Agent 学习小册子

> 按学习顺序整理。每章包含:要点、代码位置、练习与标准答案。
> 一句话总纲:**Agent = 循环 + 模型 + 工具**。

---

## 0. 全景图

```
main.ts (REPL 外层循环:一次用户输入一轮)
  ├─ ToolRegistry      工具管理:活跃/延迟、并发锁、结果截断、MCP
  ├─ PromptBuilder     系统提示:按 KV Cache 顺序拼接
  ├─ applyDefense      三层防线:每轮开始前处理历史里的工具结果
  └─ agentLoop         内层循环:一轮里模型最多跑 15 步
        └─ 重试 / 重复检测 / token 预算 / 最大步数
```

两个循环不要混淆:
- **REPL(外层)**:Read → Eval → Print → Loop,即读输入、处理、输出、再读。在 `src/main.ts`。
- **agentLoop(内层)**:一次用户输入内,模型反复"思考→调工具→再思考"。在 `src/agent/loop.ts`。

---

## 1. Agent 循环(`src/agent/loop.ts`)

### 要点
- 一步(step)= 向模型发一次请求。模型要么直接回答,要么发出 tool-call。
- 工具由 AI SDK 执行;结果回填给模型由**自己的 `while` 循环**完成。
- `messages` 就是 Agent 的记忆。模型本身无状态,每次请求都要带上完整历史。

### 骨架
```ts
while (step < MAX_STEPS) {
  const result = streamText({ model, system, tools, messages })
  for await (const part of result.fullStream) { /* text-delta / tool-call / tool-result */ }
  messages.push(...(await result.response).messages)   // 存进历史
  if (!hasToolCall) break                              // 没调工具 = 回答完毕
}
```

### 练习与标准答案
**Q1:循环靠什么条件停下来?**
- 模型不再调用工具(正常结束,最常见)
- 达到 `MAX_STEPS = 15`
- token 超过 `TOKEN_BUDGET = 50000`
- 重复检测达到 `critical`
- 重试耗尽或遇到不可重试错误,直接 `throw`

**Q2:为什么必须 `messages.push(...)`?**
模型无状态,每次请求对它都是全新开始。不追加,模型就看不到用户问过什么、自己答过什么、调过什么工具、结果是什么,无法决定下一步。

---

## 2. 四道保险

| 保险 | 位置 | 作用 |
|---|---|---|
| 最大步数 | `MAX_STEPS = 15` | 兜底,防无限循环 |
| token 预算 | `TOKEN_BUDGET = 50000` | 每步累加输入+输出;历史每步重发,越往后越贵 |
| 重试 | `retry.ts` | 嵌在 while 里的小循环,最多 3 次 |
| 重复检测 | `loop-detection.ts` | 打断工具死循环 |

### 重试(`src/agent/retry.ts`)
- **可重试**:429(限流)、529(服务过载)、408(请求超时)、所有 5xx、网络错误(ECONNRESET、ETIMEDOUT、fetch failed 等)。
- **不可重试**:其余 4xx(400 参数错、401 无权限等,重试结果不变)。
- 注意:429/529/408 本身是 4xx,但判断顺序在 4xx 规则之前,所以是例外。
- 退避:`500ms × 2^(attempt-1)`,上限 30s,再加 ±25% 随机抖动。
- 状态码是用正则从 `error.message` 抓三位数字得到的,较粗糙,可能误判。

**Q:为什么指数退避?为什么加抖动?**
- 指数增长:给服务端足够的恢复时间,固定短间隔会在恢复前耗尽重试次数;同时降低对服务端的压力。
- 抖动:避免大量客户端在同一时刻一起重试,把请求错开。

### 重复调用检测(`loop-detection.ts`)
- 指纹 = `工具名 + 参数哈希`(参数键排序后序列化)。只比工具名不够,批量 edit 的参数不同,不能算重复。
- 三个检测器,滑动窗口 30 条:

| 检测器 | 含义 | warning | critical |
|---|---|---|---|
| generic_repeat | 同工具同参数的次数 | ≥5 | ≥8 |
| ping_pong | A、B 两个调用交替 | ≥5 | ≥8 |
| global_circuit_breaker | 同调用且**结果哈希也相同** | 无 | ≥10 |

- warning 只往 `messages` 塞一条提醒;critical 才中断循环。
- 升级只由**次数阈值**决定,没有"警告后观察模型是否改变"的状态。

**Q1:为什么熔断检测放最前?**
`if` 链先匹配先返回,最严格的条件必须在前,否则会被宽松条件盖住,永远走不到。熔断需要"重复且结果相同",证据最强。

**Q2:为什么要记录结果哈希?**
参数哈希只能说明"做了同样的事",结果哈希才能说明"有没有带来新信息"。读一个正在变化的日志 10 次是正常的,读一个不变的文件 10 次是原地打转。只用参数哈希分辨不了。

---

## 3. 工具系统(`src/tools/registry.ts`)

### 工具定义模板
```ts
{ name, description, parameters(JSON Schema),
  isConcurrencySafe, isReadOnly, maxResultChars, shouldDefer, searchHint,
  execute: async (input) => ... }
```
- `name`/`description`/`parameters` 决定模型"何时用、怎么传参"。
- 新工具加入 `src/tools/index.ts` 的 `allTools`。

### 延迟工具
- `shouldDefer: true` 的工具不进模型的工具列表,系统提示里只留一行摘要(名称 + 搜索提示)。
- 模型调用 `tool_search` → `searchTools` 把工具加入 `discoveredTools` → 下一步 `toAISDKFormat()` 重新生成列表,工具才可用。
- MCP 工具默认延迟(一次可能带来几十个工具)。
- `tool_search` 自己不能延迟,否则模型永远找不到它(`tools/tool-search.ts` 定义,`main.ts` 里注册,因为要引用 `registry`)。
- 代价:多一步往返,**同一步里无法使用刚发现的工具**。

**Q1:为什么要延迟工具?**
减少上下文占用、省 token、降低无关工具造成的干扰与出错概率。类比分层存储:常用的放容量小速度快的一层,其余按需加载。更准确的类比是缓存与内存(或内存与磁盘)。

**Q2:第 1 步 `tool_search` 之后,为什么第 2 步就能用该工具?**
`discoveredTools` 是 registry 实例的状态,第 1 步写入后一直保留;`toAISDKFormat()` 在每一步 `while` 内重新调用,第 2 步生成的列表就包含新工具。

### 并发锁
- `isConcurrencySafe: true`:拿共享锁,可并行(读文件、搜索)。
- `isConcurrencySafe: false`:拿独占锁,等其他工具结束后单独执行(写文件)。
- 目的:避免同一步里"先写后读"的竞态。

**Q:`isReadOnly` 有用吗?**
目前基本没用。全项目只在 `index.ts` 启动时打印"只读/可写"标签,没有逻辑读取它。它是预留的元数据,常见用途是权限控制(只读自动放行、可写要确认)。它与 `isConcurrencySafe` 不是同一概念,只是大多数时候取值一致。

### 结果截断
`truncateResult` 保留头 60% + 尾 40%,默认 3000 字符,在工具返回时执行。

---

## 4. 工具到底是怎么执行的

以 AI SDK 7.0.42 为准(`node_modules/ai/dist/index.js`)。

1. 模型输出一段结构化文本(工具名 + JSON 参数),SDK 解析成 `tool-call` 事件。此时工具**未执行**。
2. SDK 把有 `execute` 的调用放进 `toolCallsToExecute`。
3. 模型这一步输出结束(`model-call-end`),SDK 用 `Promise.all` **同时启动**所有工具。SDK 不区分只读或可写,"谁先谁后"由 registry 的锁决定。
4. 产出 `tool-result` 事件,并放进 `result.response.messages`。

**Q:执行在谁那里?结果怎么回到模型?**
- 执行:SDK。
- 回到模型:**你的代码**。`streamText` 默认 `stopWhen = isStepCount(1)`,只跑一步。你的循环取 `result.response`,`messages.push(...)` 追加历史,再次调用 `streamText`,请求体里就带着工具结果。
- 自己写 `while` 的价值:每步结束后可以介入,插入重复检测、token 预算、重试、日志。

### 已知小缺陷(练习)
**Q:并发时 `recordResult(lastToolCall...)` 会记到哪里?有什么问题?**

事件顺序是 `call A, call B, call C, result ?, result ?, result ?`(工具在模型输出结束后才执行)。`lastToolCall` 此时一直是 **C**:
- 第一个 `tool-result` 无论属于哪个工具,都被记到 C 的记录上,可能记错。
- 之后的 `tool-result` 找不到"还没有结果哈希的 C 记录",什么也不写。
- A、B 永远没有结果哈希。

后果:依赖结果哈希的"无进展熔断"在并发场景下失灵或误判。
修法:用 `part.toolCallId` 建 `Map<toolCallId, {name, input}>`,按 id 对应,不再依赖 `lastToolCall`。

---

## 5. 系统提示与 KV Cache(`src/context/prompt-builder.ts`)

- KV Cache 按**前缀**匹配:前面一段与上次完全相同才能命中。
- 所以顺序是:不变的放前面,变化小的其次,变化大的放最后。

| 段 | 变化频率 |
|---|---|
| coreRules | 常量 |
| toolGuide | 随工具数变化 |
| deferredTools | 随 MCP 是否连上变化 |
| sessionContext | 随会话历史条数变化,最频繁 |

**Q1:`sessionContext` 有价值吗?**
价值很低。它只告诉模型"会话 default、已有 N 条历史",对决策几乎没帮助,更像演示"可变段放最后"的示例。

**Q2:关闭会话再打开,缓存还能复用吗?**
通常不能。服务端缓存有存活时间(几分钟量级),且在服务端,本项目的 `.sessions/*.jsonl` 与它无关。
一次运行内不受影响:`systemPrompt` 在启动时构建一次,之后不变,`sessionContext` 只影响恢复会话的那一次。

**Q3:为什么防线在每轮用户输入后、`agentLoop` 前执行一次,而不是每一步都执行?**
- 改动历史会让该点之后的缓存全部失效,每步都改会频繁失效。
- 一轮中正在使用的工具结果若被清掉,模型会重复读取,甚至触发重复检测。

---

## 6. 三层防线(`src/context/defense.ts`)

`applyDefense` 实际调用三个函数,但只有前两个修改消息:
`truncateToolResults` → `ttlPrune` → `estimateMessageTokens`(仅估算 token,不修改)。

| 层 | 触发 | 处理 | 返回字段 |
|---|---|---|---|
| 1. 单条截断 | 单个结果 > 200,000 字符 | 头 60% + 尾 40% | `truncated` |
| 2. 总量预算 | 总字符 > 窗口 75% | 从最老的开始,整条换成占位符 | `compacted` |
| 3. TTL 修剪 | 年龄 5 分钟 / 10 分钟 | 软修剪(留头尾各 1500)/ 硬清除 | `softPruned` / `hardPruned` |

`TokenTracker` 是计量器,不是防线,用 API 返回的真实 token 数校准估算。

**Q1:为什么只处理工具结果?**
工具结果可再生,丢了重新调用即可。用户消息和模型回复不可再生,丢失风险大,且模型不一定知道去哪里找回。代码依据:`if (msg.role !== "tool") return msg`。

**Q2:`truncateResult`(registry)与 `truncateToolResults`(defense)重复吗?**
不重复,是两道不同尺度的闸。前者在工具返回时截断到约 3000 字符;后者在下一轮开始前处理历史。因为前者已把结果压到很小,后者的 Pass 1(200,000 字符)在正常使用下几乎触发不了,主要起兜底作用。

**Q3:从最老的开始清理,对缓存有什么影响?怎么改进?**
清理点靠近开头,其后缓存全部失效。而"清到刚好低于预算"会导致之后每轮都再超预算、再清理。
改进:**高低水位**,超过 75% 触发,一次清到 50%,让两次清理之间间隔更久。其他思路:压缩成摘要(`compressor.ts`,目前未被引用);在缓存本就过期时清理,代价最小(TTL 修剪的设计初衷)。

**Q4:TTL 为什么分两档?**
渐进降级。旧结果的头尾常含有用线索,先瘦身,确认真正过时再清空。错误信息(含 error、失败、denied 等)永远不修剪,让模型记住"此路不通"。

**Q5:`timestamps` 用消息下标做 key,会错位吗?**
当前不会:只在末尾追加,且 `map` 不改变数组长度。局限:
- 恢复会话时所有历史时间被设为"现在",旧结果 5 分钟内不会被修剪(有意取舍)。
- 将来若加入"删除/压缩消息",下标会错位。更稳妥的做法是把时间戳存进消息对象本身。

---

## 7. 速查表

| 我想…… | 看哪里 |
|---|---|
| 理解主循环 | `src/agent/loop.ts` |
| 改重试策略 | `src/agent/retry.ts` |
| 改重复检测阈值 | `src/agent/loop-detection.ts` 顶部常量 |
| 新增工具 | 实现 `ToolDefinition`,加入 `src/tools/index.ts` 的 `allTools` |
| 让工具延迟加载 | 设 `shouldDefer: true`,写 `searchHint` |
| 改系统提示 | `src/context/prompt-builder.ts` |
| 改防线阈值 | `src/context/defense.ts` |
| 运行测试 | `pnpm tsx --test src/context/defense.spec.ts` |

## 8. 代码里发现的问题清单(供后续练手)

1. 并发工具调用时 `lastToolCall` 对不上,结果哈希记录错误(见第 4 章)。
2. `isReadOnly` 没有被任何逻辑使用。
3. `isRetryable` 用正则抓三位数字判断状态码,可能误判。
4. `sessionContext` 价值低,且每次恢复会话都改变系统提示。
5. Pass 2 清理到刚好低于预算,会反复破坏缓存(可改为高低水位)。
6. `timestamps` 以下标为 key,将来加入删除/压缩消息时会错位。
7. `compressor.ts` 目前未被引用。
