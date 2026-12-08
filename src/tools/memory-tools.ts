import type { MemoryStore } from "../memory/store";
import type { ToolDefinition } from "./registry";

export function createMemoryTool(memoryStore: MemoryStore): ToolDefinition {
  // 本会话内最近 save 写入的文件，禁止被紧接着 delete（防止合并结果被误删）
  const savedFiles = new Set<string>();
  return {
    name: "memory",
    description:
      "管理跨会话记忆。action: save | list | search | read | delete | lint。read/delete 需要 filename（如 project_xxx.md）；save 以 name 为唯一键，同名自动覆盖（type 变化时旧文件移入回收站）；save 返回的文件不能再 delete；delete 为软删除；lint 结果自带内容预览，不需要逐条 read",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["save", "list", "search", "read", "delete", "lint"],
        },
        name: { type: "string", description: "save 时的记忆名称" },
        description: { type: "string", description: "save 时的一句话描述" },
        type: {
          type: "string",
          enum: ["user", "feedback", "project", "reference"],
        },
        content: { type: "string", description: "save 时的记忆内容" },
        query: { type: "string", description: "search 时的搜索关键词" },
        filename: {
          type: "string",
          description: "read/delete 时的文件名，如 project_deploy-process.md",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    isConcurrencySafe: false,
    isReadOnly: false,
    execute: async (args: any) => {
      switch (args.action) {
        case "save": {
          if (!args.name || !args.type || !args.content)
            return "保存失败：需要 name、type、content";
          const filename = memoryStore.save({
            name: args.name,
            description: args.description || args.name,
            type: args.type,
            content: args.content,
          });
          savedFiles.add(filename);
          return `已保存到记忆: ${filename}`;
        }
        case "list": {
          const entries = memoryStore.list();
          if (entries.length === 0) return "当前没有存储任何记忆。";
          return (
            `记忆列表（共 ${entries.length} 条）：\n` +
            entries
              .map((e) => `  [${e.type}] ${e.name} — ${e.description}`)
              .join("\n")
          );
        }
        case "search": {
          const results = memoryStore.search(args.query || "", 5);
          if (results.length === 0)
            return `没有找到与 "${args.query}" 相关的记忆。`;
          return (
            `BM25 搜索结果（${results.length} 条）：\n` +
            results
              .map(
                (h) =>
                  `  [score=${h.score.toFixed(2)}] [${h.entry.type}] ${h.entry.name} — ${h.entry.description}`,
              )
              .join("\n")
          );
        }
        case "read":
          return (
            memoryStore.loadFile(args.filename) ??
            `文件不存在: ${args.filename}`
          );
        case "delete":
          if (savedFiles.has(args.filename))
            return `删除被拒绝：${args.filename} 刚由 save 写入，不应删除。如确需删除，请先确认并换一步操作。`;
          return memoryStore.delete(args.filename)
            ? `已删除: ${args.filename}`
            : `文件不存在: ${args.filename}`;
        case "lint": {
          const reports = memoryStore.lint();
          if (reports.length === 0) return "记忆库健康，没有发现问题。";
          const lines = [
            `记忆库 lint 报告（${reports.length} 条有问题）：`,
            "",
          ];
          for (const r of reports) {
            const fname = r.entry.filePath.split("/").pop();
            const preview = r.entry.content.slice(0, 100).replace(/\n/g, " ");
            lines.push(`📁 ${fname}  [${r.entry.type}] ${r.entry.name}`);
            lines.push(
              `   内容预览: ${preview}${r.entry.content.length > 100 ? "..." : ""}`,
            );
            for (const issue of r.issues)
              lines.push(`   • ${issue.kind}: ${issue.message}`);
            lines.push("");
          }
          lines.push(
            "提示: 基于以上报告直接操作即可（delete 删除、save 覆盖更新），不需要逐条 read。",
          );
          return lines.join("\n");
        }
        default:
          return `未知操作: ${args.action}`;
      }
    },
  };
}
