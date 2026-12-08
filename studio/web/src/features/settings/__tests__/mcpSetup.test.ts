import { describe, expect, it } from "vitest";
import { buildClientMcpGuide, buildStudioMcpSetupPrompt, MCP_CLIENT_TABS } from "../utils/mcpSetup";

describe("mcpSetup utilities", () => {
  it("builds a complete local audit-then-consent setup prompt without em-dashes", () => {
    const prompt = buildStudioMcpSetupPrompt({
      httpOrigin: "http://127.0.0.1:23262/",
      stdioScriptPath: "D:/Projects/MoneyPrinterProMax/studio/mcp/server.py",
      isRemote: false,
      needsToken: false,
    });

    expect(prompt).not.toContain("\u2014");
    expect(prompt).toContain("BƯỚC 0 - KIỂM TRA HỆ THỐNG HIỆN TẠI");
    expect(prompt).toContain("CONSENT GATE");
    expect(prompt).toContain("BƯỚC 1 - CÀI MCP moneyprinter THEO ĐÚNG HOST");
    expect(prompt).toContain("BƯỚC 2 - KIỂM CHỨNG SAU KHI CÀI");
    expect(prompt).toContain("http://127.0.0.1:23262/mcp");
    expect(prompt).toContain("~/.gemini/config/mcp_config.json");
    expect(prompt).toContain("D:/Projects/MoneyPrinterProMax/studio/mcp/server.py");
    expect(prompt).toContain("start-backend.bat");
  });

  it("uses token placeholders in remote setup prompt and never leaks secrets", () => {
    const prompt = buildStudioMcpSetupPrompt({
      httpOrigin: "https://gpu-box.tailnet.ts.net",
      stdioScriptPath: "studio/mcp/server.py",
      isRemote: true,
      needsToken: true,
    });

    expect(prompt).not.toContain("\u2014");
    expect(prompt).toContain("https://gpu-box.tailnet.ts.net/mcp");
    expect(prompt).toContain("$" + "{STUDIO_SESSION_TOKEN}");
    expect(prompt).toContain("<STUDIO_SESSION_TOKEN>");
    expect(prompt).not.toContain("start-backend.bat");
  });

  it("generates manual guides and valid config snippets for all supported agents", () => {
    const opts = {
      httpOrigin: "https://gpu-box.tailnet.ts.net",
      stdioScriptPath: "studio/mcp/server.py",
      isRemote: true,
      needsToken: true,
    };

    expect(MCP_CLIENT_TABS).toHaveLength(5);

    const agy = buildClientMcpGuide("antigravity", opts);
    const agyJson = JSON.parse(agy.snippet) as {
      mcpServers: { moneyprinter: { url: string; headers?: Record<string, string> } };
    };
    expect(agy.configPath).toBe("~/.gemini/config/mcp_config.json");
    expect(agyJson.mcpServers.moneyprinter.url).toBe("https://gpu-box.tailnet.ts.net/mcp");
    expect(agyJson.mcpServers.moneyprinter.headers?.Authorization).toBe(
      `Bearer ${"$"}{STUDIO_SESSION_TOKEN}`,
    );

    const cursor = buildClientMcpGuide("cursor", opts);
    const cursorJson = JSON.parse(cursor.snippet) as {
      mcpServers: { moneyprinter: { url: string } };
    };
    expect(cursorJson.mcpServers.moneyprinter.url).toBe("https://gpu-box.tailnet.ts.net/mcp");

    const claudeCode = buildClientMcpGuide("claude_code", opts);
    expect(claudeCode.snippet).toContain("claude mcp add --transport http moneyprinter");
    expect(claudeCode.snippet).toContain("<STUDIO_SESSION_TOKEN>");

    const codex = buildClientMcpGuide("codex", opts);
    expect(codex.snippet).toContain("[mcp_servers.moneyprinter]");
    expect(codex.snippet).toContain('bearer_token_env_var = "STUDIO_SESSION_TOKEN"');

    const desktop = buildClientMcpGuide("claude_desktop", opts);
    const desktopJson = JSON.parse(desktop.snippet) as {
      mcpServers: {
        moneyprinter: { command: string; args: string[]; env: Record<string, string> };
      };
    };
    expect(desktopJson.mcpServers.moneyprinter.command).toBe("python");
    expect(desktopJson.mcpServers.moneyprinter.args).toEqual(["studio/mcp/server.py"]);
    expect(desktopJson.mcpServers.moneyprinter.env.STUDIO_API_URL).toBe(
      "https://gpu-box.tailnet.ts.net",
    );
  });
});
