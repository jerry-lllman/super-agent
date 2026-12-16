#!/usr/bin/env node
// 启动器：package.json 的 bin 指向本文件，而不是 src/index.ts。
// 原因：项目没有构建步骤，bin 入口必须是 node 能直接执行的文件，
// 而 node 默认不能运行 TS，所以这里找到项目内的 tsx 来运行 src/index.ts。
// 如果以后改用 tsup 等构建方案，bin 直接指向 dist/index.js 即可删除本文件。
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

let tsxCli;
try {
  tsxCli = require.resolve("tsx/cli", { paths: [projectRoot] });
} catch {
  console.error("  ✗ 未找到 tsx，请先在项目目录执行 pnpm install");
  process.exit(1);
}

const child = spawn(
  process.execPath,
  [tsxCli, path.join(projectRoot, "src/index.ts"), ...process.argv.slice(2)],
  { stdio: "inherit" },
);

child.on("error", (err) => {
  console.error(`  ✗ 启动失败: ${err.message}`);
  process.exit(1);
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
