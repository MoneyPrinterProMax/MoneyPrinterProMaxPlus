export type McpClientId = "antigravity" | "claude_code" | "cursor" | "codex" | "claude_desktop";

export interface McpSetupOptions {
  httpOrigin: string;
  stdioScriptPath: string;
  isRemote: boolean;
  needsToken: boolean;
}

export interface ClientMcpGuide {
  id: McpClientId;
  label: string;
  configPath: string;
  summary: string;
  steps: string[];
  snippetLabel: string;
  snippet: string;
}

export const MCP_CLIENT_TABS: readonly { key: McpClientId; label: string }[] = [
  { key: "antigravity", label: "Antigravity" },
  { key: "claude_code", label: "Claude Code" },
  { key: "cursor", label: "Cursor" },
  { key: "codex", label: "Codex" },
  { key: "claude_desktop", label: "Claude Desktop" },
];

export const MCP_SETUP_OVERVIEW_ITEMS = [
  {
    key: "audit",
    title: "1. Kiểm tra trước",
    detail: "Đọc cấu hình sẵn có, chưa tự ý sửa",
  },
  {
    key: "merge",
    title: "2. Gộp an toàn",
    detail: "Thêm moneyprinter, giữ nguyên MCP cũ",
  },
  {
    key: "transport",
    title: "3. HTTP & stdio",
    detail: "30 công cụ HTTP, 33 công cụ stdio",
  },
  {
    key: "security",
    title: "4. Khóa bảo mật",
    detail: "Không lộ token, khóa proxy và nguồn phí",
  },
] as const;

export function normalizeOrigin(httpOrigin: string): string {
  const cleaned = httpOrigin.trim().replace(/\/+$/, "");
  return cleaned || "http://127.0.0.1:23262";
}

const TOKEN_ENV_PLACEHOLDER = "$" + "{STUDIO_SESSION_TOKEN}";

function buildHttpJsonSnippet(mcpHttpUrl: string, needsToken: boolean): string {
  const entry: Record<string, unknown> = {
    url: mcpHttpUrl,
  };
  if (needsToken) {
    entry.headers = {
      Authorization: `Bearer ${TOKEN_ENV_PLACEHOLDER}`,
    };
  }
  return JSON.stringify(
    {
      mcpServers: {
        moneyprinter: entry,
      },
    },
    null,
    2,
  );
}

function buildStdioJsonSnippet(opts: McpSetupOptions): string {
  const origin = normalizeOrigin(opts.httpOrigin);
  const env: Record<string, string> = {
    STUDIO_API_URL: origin,
  };
  if (opts.needsToken) {
    env.STUDIO_SESSION_TOKEN = TOKEN_ENV_PLACEHOLDER;
  }
  return JSON.stringify(
    {
      mcpServers: {
        moneyprinter: {
          command: "python",
          args: [opts.stdioScriptPath],
          env,
        },
      },
    },
    null,
    2,
  );
}

export function buildStudioMcpSetupPrompt(opts: McpSetupOptions): string {
  const origin = normalizeOrigin(opts.httpOrigin);
  const mcpHttpUrl = `${origin}/mcp`;

  const pingHint = opts.isRemote
    ? ""
    : " Nếu chưa chạy và đang ở máy local, ghi nhận có thể bật qua start-backend.bat hoặc dùng chế độ stdio tự khởi động ngầm backend.";

  const tokenAuditNote = opts.needsToken
    ? " và biến môi trường STUDIO_SESSION_TOKEN đã được thiết lập hay còn thiếu."
    : ".";

  const consentUserAction = opts.needsToken
    ? " (điền STUDIO_SESSION_TOKEN thật ngoài khung chat và tải lại MCP)."
    : " (bấm tải lại MCP Servers trong IDE sau khi lưu nếu cần).";

  const authRule = opts.needsToken
    ? `- Xác thực: Header Authorization: Bearer ${TOKEN_ENV_PLACEHOLDER} (hoặc placeholder <STUDIO_SESSION_TOKEN>, không dán token thật vào chat).`
    : "- Xác thực: Chế độ loopback cục bộ mặc định không yêu cầu header token.";

  const antigravityHeaderNote = opts.needsToken
    ? ` kèm header "Authorization": "Bearer ${TOKEN_ENV_PLACEHOLDER}"`
    : "";

  const claudeCodeHeaderFlag = opts.needsToken
    ? ' --header "Authorization: Bearer <STUDIO_SESSION_TOKEN>"'
    : "";

  const codexTokenNote = opts.needsToken ? ' và bearer_token_env_var = "STUDIO_SESSION_TOKEN"' : "";

  const stdioTokenEnv = opts.needsToken ? ', "STUDIO_SESSION_TOKEN": "<STUDIO_SESSION_TOKEN>"' : "";

  return [
    "Hãy thực hiện quy trình thiết lập kết nối MCP MoneyPrinterProMaxPlus Studio (moneyprinter) theo nguyên tắc TƯỜNG MINH và LUÔN XIN PHÉP NGƯỜI DÙNG trước khi sửa file cấu hình hay chạy lệnh cài đặt.",
    "Tuyệt đối giữ bí mật: không yêu cầu dán token thật vào khung chat, không ghi raw token vào prompt hay Git, và chỉ gộp (merge) thêm key moneyprinter chứ tuyệt đối không ghi đè làm mất các MCP server đang có.",
    "",
    "BƯỚC 0 - KIỂM TRA HỆ THỐNG HIỆN TẠI (READ-ONLY AUDIT, CHƯA SỬA GÌ):",
    "Nhận diện IDE/AI host đang chạy (Antigravity, Claude Code, Cursor, Codex hoặc Claude Desktop) và kiểm tra đủ 4 hạng mục sau:",
    `1. Trạng thái Studio Backend (${origin}): gọi thử GET ${origin}/ping xem đã trả về pong chưa.${pingHint}`,
    "2. Chọn chế độ kết nối phù hợp (Streamable HTTP vs stdio):",
    `  + Streamable HTTP (${mcpHttpUrl}, 30 tools): gọn nhất cho Antigravity, Claude Code, Cursor, Codex (không cần cài Python trên máy khách, hoạt động cả local lẫn Tailnet).`,
    `  + Local stdio (python "${opts.stdioScriptPath}", 33 tools): bắt buộc cho Claude Desktop, hoặc chọn khi muốn dùng thêm 2 công cụ chép file trực tiếp trên máy khách (studio_upload_local_file, studio_download_artifact) và tự bật ngầm backend local. Nếu chọn stdio, kiểm tra python --version (>= 3.10, thuần Python stdlib không cần cài pip).`,
    "3. Cấu hình MCP hiện tại của host:",
    `  Kiểm tra file cấu hình tương ứng của host đang chạy (~/.gemini/config/mcp_config.json cho Antigravity, ~/.claude.json hoặc claude mcp list cho Claude Code, ~/.cursor/mcp.json hoặc .cursor/mcp.json cho Cursor, ~/.codex/config.toml cho Codex, %APPDATA%/Claude/claude_desktop_config.json hoặc ~/Library/Application Support/Claude/claude_desktop_config.json cho Claude Desktop) xem đã có server moneyprinter đúng địa chỉ chưa${tokenAuditNote}`,
    "4. Kết nối thực tế (nếu MCP đã nạp trong phiên): gọi thử tool studio_get_status để kiểm tra FFmpeg, encoder, giọng đọc mặc định và trạng thái kênh YouTube / Fanpage.",
    "",
    "SAU BƯỚC 0 -> BÁO CÁO & XIN XÁC NHẬN (CONSENT GATE):",
    `In bảng tóm tắt ngắn gọn 3 nhóm: (a) Đã đủ & hoạt động tốt (giữ nguyên, không ghi đè), (b) Đang thiếu hoặc sai địa chỉ (nêu rõ đường dẫn file cấu hình sẽ merge, chế độ HTTP hay stdio đề xuất và tác dụng 1 dòng), (c) Cần user tự thực hiện${consentUserAction}`,
    "Hỏi rõ người dùng đồng ý cho phép cài đặt rồi mới thực hiện Bước 1 dưới đây:",
    "",
    "BƯỚC 1 - CÀI MCP moneyprinter THEO ĐÚNG HOST (KHI USER ĐỒNG Ý):",
    `- URL (Streamable HTTP): ${mcpHttpUrl}`,
    authRule,
    `- Antigravity: merge khối mcpServers.moneyprinter với url = "${mcpHttpUrl}"${antigravityHeaderNote} vào ~/.gemini/config/mcp_config.json (giữ nguyên mọi MCP server khác như pegacorn-pms).`,
    `- Claude Code: chạy lệnh claude mcp add --transport http moneyprinter ${mcpHttpUrl}${claudeCodeHeaderFlag} hoặc merge vào ~/.claude.json.`,
    `- Cursor: merge khối mcpServers.moneyprinter với url = "${mcpHttpUrl}" vào ~/.cursor/mcp.json (hoặc .cursor/mcp.json).`,
    `- Codex: merge khối [mcp_servers.moneyprinter] với url = "${mcpHttpUrl}"${codexTokenNote} vào ~/.codex/config.toml.`,
    `- Chế độ stdio (cho Claude Desktop hoặc khi user muốn đủ 33 tools kèm upload/download file cục bộ): merge mcpServers.moneyprinter gồm command = "python", args = ["${opts.stdioScriptPath}"], env = { "STUDIO_API_URL": "${origin}"${stdioTokenEnv} }.`,
    "",
    "BƯỚC 2 - KIỂM CHỨNG SAU KHI CÀI & QUY TẮC VẬN HÀNH STUDIO:",
    "- Kiểm tra lại file JSON/TOML sau khi merge đảm bảo đúng cú pháp và không mất cấu hình cũ.",
    `- Gửi thử 1 request JSON-RPC initialize + tools/list tới ${mcpHttpUrl} (hoặc chạy thử python "${opts.stdioScriptPath}" --no-auto-start với gói initialize trên stdin nếu cài stdio) để xác nhận server phản hồi danh sách tools hợp lệ, sau đó hướng dẫn user reload MCP nếu cần.`,
    "- Quy tắc khi dùng MCP moneyprinter: gọi studio_get_status và studio_list_catalogs trước để chọn giọng vi-VN và font tiếng Việt (BeVietnamPro), ưu tiên wait=true khi tạo video để không lặp vòng hỏi tiến độ, luôn hỏi user trước khi bật confirm_paid_source=true cho nguồn trả phí, đọc chỉ số qua studio_get_social_analytics, soạn nháp bằng studio_stage_publish_draft và chỉ gọi studio_schedule_approved_publish sau khi user đã bấm duyệt trên giao diện Web.",
  ].join("\n");
}

export function buildClientMcpGuide(client: McpClientId, opts: McpSetupOptions): ClientMcpGuide {
  const origin = normalizeOrigin(opts.httpOrigin);
  const mcpHttpUrl = `${origin}/mcp`;

  switch (client) {
    case "antigravity":
      return {
        id: client,
        label: "Antigravity",
        configPath: "~/.gemini/config/mcp_config.json",
        summary: "Kết nối Streamable HTTP trực tiếp tới Studio backend",
        snippetLabel: "Cấu hình ~/.gemini/config/mcp_config.json",
        snippet: buildHttpJsonSnippet(mcpHttpUrl, opts.needsToken),
        steps: [
          "Mở tệp mcp_config.json toàn cục của Antigravity.",
          "Gộp thêm mục moneyprinter vào mcpServers và giữ nguyên các server khác.",
          opts.needsToken
            ? "Đặt biến môi trường STUDIO_SESSION_TOKEN rồi tải lại danh sách MCP."
            : "Lưu tệp cấu hình rồi tải lại danh sách MCP trong Antigravity.",
        ],
      };

    case "claude_code":
      return {
        id: client,
        label: "Claude Code",
        configPath: "~/.claude.json / .mcp.json",
        summary: "Thêm máy chủ HTTP trực tiếp bằng CLI của Claude Code",
        snippetLabel: "Lệnh cài nhanh trong terminal",
        snippet: opts.needsToken
          ? `claude mcp add --transport http moneyprinter ${mcpHttpUrl} --header "Authorization: Bearer <STUDIO_SESSION_TOKEN>"`
          : `claude mcp add --transport http moneyprinter ${mcpHttpUrl}`,
        steps: [
          "Mở terminal trên máy cần kết nối với Studio.",
          opts.needsToken
            ? "Thay mã phiên thực tế vào chỗ token rồi chạy lệnh bên dưới."
            : "Chạy trực tiếp lệnh bên dưới trong terminal.",
          "Chạy claude mcp list để xác nhận kết nối đã sẵn sàng.",
        ],
      };

    case "cursor":
      return {
        id: client,
        label: "Cursor",
        configPath: "~/.cursor/mcp.json (hoặc .cursor/mcp.json)",
        summary: "Cấu hình JSON cho Cursor MCP toàn cục hoặc theo repo",
        snippetLabel: "Cấu hình mcp.json",
        snippet: buildHttpJsonSnippet(mcpHttpUrl, opts.needsToken),
        steps: [
          "Mở mcp.json toàn cục hoặc của workspace trong Cursor.",
          "Gộp thêm khóa moneyprinter vào bên trong mcpServers.",
          "Mở Cursor Settings mục MCP để kiểm tra trạng thái hoạt động.",
        ],
      };

    case "codex":
      return {
        id: client,
        label: "Codex",
        configPath: "~/.codex/config.toml",
        summary: opts.needsToken
          ? "Dùng Streamable HTTP kèm biến môi trường STUDIO_SESSION_TOKEN"
          : "Cấu hình TOML kết nối Streamable HTTP cục bộ",
        snippetLabel: "Cấu hình ~/.codex/config.toml",
        snippet: opts.needsToken
          ? [
              "[mcp_servers.moneyprinter]",
              `url = "${mcpHttpUrl}"`,
              'bearer_token_env_var = "STUDIO_SESSION_TOKEN"',
            ].join("\n")
          : ["[mcp_servers.moneyprinter]", `url = "${mcpHttpUrl}"`].join("\n"),
        steps: [
          "Mở tệp config.toml trong thư mục cấu hình Codex.",
          opts.needsToken
            ? "Đặt biến môi trường STUDIO_SESSION_TOKEN trước khi khởi chạy Codex."
            : "Thêm đoạn TOML bên dưới vào cuối tệp cấu hình.",
          "Khởi động lại phiên Codex để nạp danh sách công cụ mới.",
        ],
      };

    case "claude_desktop":
      return {
        id: client,
        label: "Claude Desktop",
        configPath: "%APPDATA%/Claude/claude_desktop_config.json",
        summary: "Chế độ stdio thuần Python stdlib gồm đủ 33 công cụ chép tệp",
        snippetLabel: "Cấu hình claude_desktop_config.json",
        snippet: buildStdioJsonSnippet(opts),
        steps: [
          "Mở tệp cấu hình của Claude Desktop trên Windows hoặc macOS.",
          "Gộp thêm khối moneyprinter vào mcpServers với đường dẫn server.py.",
          "Khởi động lại hoàn toàn Claude Desktop để kích hoạt kết nối.",
        ],
      };
  }
}
