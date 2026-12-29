import { describe, expect, it } from "vitest";
import {
  buildMediaPrompt,
  buildTunnelWsUrl,
  detectMediaRefusal,
  extractEssentialMuseCookies,
  extractLatestUserTurn,
  flattenChatMessages,
  htmlBubbleToText,
  isTransientMediaFailure,
  isValidMuseThreadUrl,
  LOGIN_HINTS,
  makeMediaFilename,
  normalizeGatewayUrl,
  parsePairingInput,
  parseUsageText,
  pickMediaUrl,
  REGION_BLOCK_HINTS,
  randomJitterMs,
  sanitizeMuseThreadUrl,
} from "../../../extension/muse-bridge/muse_core.js";

describe("MPPMP Muse Bridge core helpers", () => {
  it("normalizes gateway URLs and parses pairing bundles cleanly", () => {
    expect(normalizeGatewayUrl("https://mppmp.pegacorn.dev/")).toBe("https://mppmp.pegacorn.dev");
    expect(buildTunnelWsUrl("https://mppmp.pegacorn.dev")).toBe(
      "wss://mppmp.pegacorn.dev/api/studio/worker/muse2api-tunnel",
    );

    const payload = Buffer.from(
      JSON.stringify({ u: "https://mppmp.pegacorn.dev", t: "mppm_wrk_test123" }),
    )
      .toString("base64url")
      .replace(/=+$/, "");
    const parsed = parsePairingInput(`mppm_pair_${payload}`);
    expect(parsed.gatewayUrl).toBe("https://mppmp.pegacorn.dev");
    expect(parsed.token).toBe("mppm_wrk_test123");
    expect(parsed.error).toBeUndefined();
  });

  it("extracts required muse.ai cookies and computes earliest login expiry", () => {
    const res = extractEssentialMuseCookies([
      { name: "hatch_sess", value: "s1", domain: ".muse.ai", expirationDate: 2000000000 },
      {
        name: "hatch_native_auth_device",
        value: "d1",
        domain: "muse.ai",
        expirationDate: 1990000000,
      },
      { name: "other", value: "x", domain: "example.com", expirationDate: 100 },
    ]);
    expect(res.hasRequired).toBe(true);
    expect(res.missing).toEqual([]);
    expect(res.count).toBe(2);
    expect(res.earliestExpiry).toBe(1990000000);
  });

  it("flattens single-turn and multi-turn chat prompts matching upstream rules", () => {
    const single = flattenChatMessages([{ role: "user", content: "Say OK" }]);
    expect(single.text).toBe("Say OK");

    const multi = flattenChatMessages([
      { role: "system", content: "Be concise" },
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Describe" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
    ]);
    expect(multi.text).toContain("<system_instructions>\nBe concise\n</system_instructions>");
    expect(multi.text).toContain("[User]\nDescribe");
    expect(multi.images).toEqual(["data:image/png;base64,AAA"]);
    expect(multi.attachments).toEqual([]);
  });

  it("offloads prompts over 350k chars into .txt attachments while keeping the recent tail inline", () => {
    const hugeSingle = flattenChatMessages([
      { role: "user", content: `${"A".repeat(260_000)}${"B".repeat(120_000)}` },
    ]);
    expect(hugeSingle.attachments).toHaveLength(1);
    expect(hugeSingle.attachments[0]?.filename).toBe("prompt_context.txt");
    expect(hugeSingle.attachments[0]?.mime).toBe("text/plain");
    expect(
      hugeSingle.attachments[0]?.dataUrl.startsWith(
        "data:text/plain;name=prompt_context.txt;base64,",
      ),
    ).toBe(true);
    expect(hugeSingle.text).toContain("prompt_context.txt");
    expect(hugeSingle.text.endsWith("B".repeat(120_000))).toBe(true);
    expect(hugeSingle.text.length).toBeLessThan(121_000);

    const hugeMulti = flattenChatMessages([
      { role: "system", content: "Keep context" },
      { role: "user", content: "Old turn ".repeat(35_000) },
      { role: "assistant", content: "Old reply ".repeat(15_000) },
      { role: "user", content: "Latest concise question?" },
    ]);
    expect(hugeMulti.attachments).toHaveLength(1);
    expect(hugeMulti.attachments[0]?.filename).toBe("conversation_history.txt");
    expect(hugeMulti.text).toContain("conversation_history.txt");
    expect(hugeMulti.text).toContain("[User]\nLatest concise question?");
    expect(hugeMulti.text.length).toBeLessThan(120_000);
  });

  it("builds image/video prompts, parses usage dialogs, and selects media URLs", () => {
    expect(buildMediaPrompt("Sunset", "image", "9:16")).toBe(
      "Generate an image (aspect ratio 9:16): Sunset",
    );
    expect(buildMediaPrompt("Pan", "video", "16:9", 8)).toBe(
      "Generate a video (aspect ratio 16:9, 8 seconds long): Pan",
    );

    const usage = parseUsageText(
      "Usage\nFree plan\nWeekly limit resets on Oct 12\n37.5% used\nAdditional tokens\n(1.5M left)\nLanguage",
    );
    expect(usage).toEqual({
      plan: "Free plan",
      weekly_used_pct: 37.5,
      resets_at: "Oct 12",
      extra_used_pct: null,
      extra_left: "1.5M left",
      found: true,
    });

    const dualUsage = parseUsageText(
      "Usage\nFree plan\nWeekly limit resets on Jan 4\n0% used\nAdditional tokens\nNever expires\n0% used (2B tokens left)\nUpgrade\nLanguage",
    );
    expect(dualUsage).toEqual({
      plan: "Free plan",
      weekly_used_pct: 0,
      resets_at: "Jan 4",
      extra_used_pct: 0,
      extra_left: "2B tokens left",
      found: true,
    });

    expect(htmlBubbleToText("<p>Hello <strong>world</strong></p>", "fallback")).toBe(
      "Hello **world**",
    );
    expect(pickMediaUrl(["https://example.com", "blob:https://muse.ai/123"], "video")).toBe(
      "blob:https://muse.ai/123",
    );
    expect(
      pickMediaUrl(
        [
          "https://s.metaaiusercontent.com/poster_123.jpg?token=abc",
          "data:image/jpeg;base64,AAA",
          "https://s.metaaiusercontent.com/v/clip123?token=abc",
        ],
        "video",
      ),
    ).toBe("https://s.metaaiusercontent.com/v/clip123?token=abc");
    expect(pickMediaUrl(["https://video.xx.fbcdn.net/v/t42/999?_nc_cat=1"], "video")).toBe(
      "https://video.xx.fbcdn.net/v/t42/999?_nc_cat=1",
    );
    expect(
      pickMediaUrl(
        [
          "https://440ae3d5.metaaivm.com/media/raw/clip.mp4",
          "sandbox://workspace/clip.mp4",
          "https://muse.ai/api/hatch/vm/wake",
          "https://s.metaaiusercontent.com/poster_123.jpg?token=abc",
          "data:image/jpeg;base64,AAA",
        ],
        "video",
      ),
    ).toBeNull();
    expect(
      pickMediaUrl(
        ["https://muse.ai/images/avatars/mascot.mp4", "https://muse.ai/animations/idle.mp4"],
        "video",
      ),
    ).toBeNull();
    expect(makeMediaFilename("image", "image/png")).toMatch(/^img_[0-9a-f]{16}\.png$/);
    expect(makeMediaFilename("video", "video/mp4")).toMatch(/^vid_[0-9a-f]{16}\.mp4$/);

    expect(
      detectMediaRefusal(
        "The generation was blocked because video generation isn't available for your account",
        "video",
      ),
    ).toContain("video generation isn't available for your account");
    expect(detectMediaRefusal("Here is your generated video", "video")).toBeNull();
    expect(
      isTransientMediaFailure(
        "The video didn't generate this time - the model was overloaded, so there's no MP4 yet. Your start and end frames and the full hands/tool-only foam cannon prompt are saved and ready to retry.",
      ),
    ).toBe(true);
    expect(isTransientMediaFailure("Here is your generated video")).toBe(false);
    expect(
      isTransientMediaFailure(
        "The generation was blocked because video generation isn't available for your account",
      ),
    ).toBe(false);
    expect(LOGIN_HINTS).toContain("authentication required");
    expect(randomJitterMs(500, 500)).toBe(500);
    for (let i = 0; i < 20; i += 1) {
      const sample = randomJitterMs(800, 1600);
      expect(sample).toBeGreaterThanOrEqual(800);
      expect(sample).toBeLessThanOrEqual(1600);
    }
    expect(LOGIN_HINTS).toContain("unauthorized");
    expect(REGION_BLOCK_HINTS).toContain("not available in your country");
    expect(REGION_BLOCK_HINTS).toContain("unsupported region");

    expect(sanitizeMuseThreadUrl("https://muse.ai/thread/abc_123/?foo=1#bar")).toBe(
      "https://muse.ai/thread/abc_123",
    );
    expect(sanitizeMuseThreadUrl("https://muse.ai/thread/new")).toBe("");
    expect(isValidMuseThreadUrl("https://muse.ai/thread/xyz987")).toBe(true);
    expect(isValidMuseThreadUrl("https://muse.ai/thread/new")).toBe(false);

    const latest = extractLatestUserTurn([
      { role: "system", content: "System DNA" },
      { role: "user", content: "First prompt" },
      { role: "assistant", content: '{"scenes":[]}' },
      { role: "user", content: "Make scene 2 more dramatic" },
    ]);
    expect(latest.text).toBe("Make scene 2 more dramatic");
    expect(latest.attachments).toEqual([]);
  });
});
