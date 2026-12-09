# 工具层改造最佳实践（对标 Claude Code / DeepSeek Harness）

> 拿掉内置向量 RAG 后，Agent 理解代码库和翻阅大文档（如 500 页 Markdown 手册）的上限，完全取决于 `read_file`、`grep`、`glob`、`bash` 这几个基础工具的质量。
>
> 本文对照 `super-agent` 当前源码，给出每个工具的现状痛点与生产级改造方案。

---

## 一、`read_file`：支持行号与分段读取（最高优先级）

### 现状痛点（`src/tools/file-tools.ts`）

- `maxResultChars: 500`：仅约 15 行代码，模型根本无法完整阅读一个函数或文档章节。
- 无 `offset` / `limit` 参数：当 `grep` 返回 `src/foo.ts:320` 时，模型无法跳到第 320 行开始读，也无法分页翻阅大文件。
- 输出不带行号：模型难以精确定位上下文，也不利于汇报引用位置。

### 改造规范

1. **扩展入参**：
   - `path: string`（必填）
   - `offset?: number`（1-based 起始行，默认 `1`）
   - `limit?: number`（本次读取最大行数，默认 `300` 或 `500`）
2. **输出带行号**：格式化为 `${lineNum}: ${line}`，末尾附带总行数提示（例如 `（显示 1-300 行，共 1240 行；如需继续请传 offset=301）`）。
3. **放宽字符上限**：将 `maxResultChars` 从 `500` 调整为 `20000 ~ 30000`。

---

## 二、`grep`：升级为 `@vscode/ripgrep`（性能与精度核心）

### 现状痛点（`src/tools/search-tools.ts`）

- 使用 Node.js 同步递归 `readdirSync` + `readFileSync`，在大仓库里会阻塞事件循环且速度慢。
- 忽略规则仅硬编码了 `node_modules / .git / dist / build`，不识别项目自身的 `.gitignore`。
- 缺少 `include` 文件过滤参数（无法只搜 `*.ts` 或 `*.md`）。
- 匹配上限硬编码 `50` 条，且没有**单行长度截断**（命中压缩后的 `.min.js` 会瞬间吃光 `maxResultChars: 3000`）。

### 改造规范（DeepSeek Harness 同款思路）

1. **安装自带二进制的 ripgrep**：
   ```bash
   pnpm add @vscode/ripgrep
   ```
   > 优势：自带跨平台 `rg` 可执行文件，无需用户本机预装 `ripgrep`，也无需编译 C++ 扩展。
2. **参数设计**：
   - `pattern: string`（ripgrep 正则表达式）
   - `path?: string`（目标文件或目录，默认当前目录）
   - `include?: string`（单条 glob 过滤，例如 `*.ts`、`*.{md,mdx}`，传给 `--glob`）
3. **调用方式与安全边界**：
   - 使用异步 `spawn(rgPath, ["--json", "--regexp", pattern, ...])`，用 JSON 行协议解析文件路径、行号、匹配行，避免文件名含冒号时的解析歧义。
   - 默认遵守 `.gitignore`；对单行文本做长度截断（如超过 `300` 字符加 `...`）。
   - 匹配上限提升至 `200 ~ 250` 条；超出上限时，将完整结果落盘到临时文件并提示路径。

---

## 三、`glob`：按修改时间排序 + 数量封顶

### 现状痛点（`src/tools/search-tools.ts`）

- 无结果数量上限：在大型仓库执行 `**/*` 会一次性返回上千条路径，严重浪费上下文。
- 按字母序（`.sort()`）返回，最近正在改的文件往往沉在列表底部。

### 改造规范

1. **结果封顶**：最多内联返回 `100` 条路径，超出部分提示总条数（或落盘保存完整列表）。
2. **按修改时间（mtime）倒序排列**：最近修改的文件排在最前面（Claude Code 与 DeepSeek Harness 均采用此策略）。
3. **可选合并依赖**：如果 `grep` 已经引入 `@vscode/ripgrep`，`glob` 可直接用同一二进制执行：
   ```bash
   rg --files --glob <pattern> --sort=modified
   ```
   完成后即可顺手卸载 `fast-glob`，减少一个依赖。

---

## 四、`bash`：异步 `spawn` + 保留尾部输出

### 现状痛点（`src/tools/shell-tools.ts`）

- 使用同步 `execSync`：命令执行期间整个 Node 进程卡死，无法响应中断信号。
- 每次调用都先多跑一次 `execSync("echo test")` 做环境探测，属于不必要的开销。
- `timeout: 10000`（10 秒）过短：安装依赖、构建、跑测试经常超时。
- `maxResultChars: 3000` 截断如果保留头部，会丢掉最关键的报错信息——**构建报错与单测堆栈通常在输出的最后几十行**。

### 改造规范

1. **改为异步 `spawn`**：支持流式收集 stdout/stderr、优雅超时终止（SIGTERM → SIGKILL）。
2. **环境探测只做一次**：启动时或首次调用时缓存结果，不再每条命令都跑 `echo test`。
3. **超时与工作目录**：默认超时 `60000ms`（可配置上限），可选支持 `workdir` 参数避免频繁 `cd && ...`。
4. **尾部保留 + 完整日志落盘**：超过 `maxResultChars` 时，保留输出**尾部**并附带完整日志文件路径。

---

## 五、`write_file` 与 `edit_file`：细节防呆

### 现状痛点（`src/tools/file-tools.ts`）

- `write_file` 写入不存在的子目录（如 `docs/agent-harness/README.md`）时会直接抛 `ENOENT`。
- `edit_file` 描述里有错别字（“制定内容”应为“指定内容”），且不支持一次性批量替换同一变量名。

### 改造规范

1. `write_file` 写盘前执行 `mkdirSync(dirname(resolved), { recursive: true })`。
2. `edit_file` 新增可选参数 `replace_all?: boolean`（默认 `false`，保持严格唯一匹配；显式传 `true` 时使用 `replaceAll` 批量替换）。
3. 进阶约束（参考 Claude Code）：记录本会话已读文件集合，对已有文件在 `edit_file` / `write_file` 前要求模型先 `read_file`，减少凭记忆瞎改导致的误覆盖。

---

## 改造前后对照速查

| 工具 | 当前状态 | 生产级 Harness 目标 |
| :--- | :--- | :--- |
| `read_file` | 全量读、无行号、截断 500 字符 | `offset/limit` 分页、带行号、上限 20k~30k 字符 |
| `grep` | 同步 Node 递归、硬编码忽略、50 条 | `@vscode/ripgrep` (`rg --json`)、`.gitignore`、`include`、250 条 + 单行截断 |
| `glob` | `fast-glob`、字母序、无上限 | `rg --files`（或 `fast-glob`）、mtime 倒序、上限 100 条 |
| `bash` | `execSync`、10s 超时、头部截断 | 异步 `spawn`、60s 默认超时、**尾部保留** + 落盘 |
| `write_file` | 父目录不存在会报错 | 自动 `mkdirSync(..., { recursive: true })` |
| `edit_file` | 仅单次替换 | 增加可选 `replace_all` |

