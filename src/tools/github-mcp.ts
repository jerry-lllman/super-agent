import { MCPOfficialClient } from "./mcp-client-official";
import type { ToolRegistry } from "./registry";

// 连接 GitHub MCP 服务器并注册其工具；缺少凭据或连接失败时跳过，不影响主流程。
export async function connectGithubMCP(registry: ToolRegistry): Promise<void> {
  const githubToken = process.env.GITHUB_PERSONAL_ACCESS_TOKEN;
  if (!githubToken) {
    console.log("\n未配置 GITHUB_PERSONAL_ACCESS_TOKEN，跳过 Github MCP 服务器连接");
    return;
  }

  console.log("\n正在连接 Github MCP 服务器 (官方 SDK)...");

  try {
    const client = new MCPOfficialClient("npx", ["-y", "@modelcontextprotocol/server-github"], {
      GITHUB_PERSONAL_ACCESS_TOKEN: githubToken,
    });
    const tools = await registry.registerMCPServer("github", client);
    console.log(`   已注册 ${tools.length} 个 MCP 工具`);
  } catch (error) {
    console.log(`   Github MCP连接失败：${error instanceof Error ? error.message : error}`);
  }
}
