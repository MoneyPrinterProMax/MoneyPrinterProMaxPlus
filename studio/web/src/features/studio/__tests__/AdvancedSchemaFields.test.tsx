import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CatalogsResponse } from "../../../shared/api";
import { buildDirtySectionPatch, MASK_SENTINEL } from "../../settings/utils/settingsMask";
import { AdvancedSchemaFields } from "../AdvancedSchemaFields";
import { DEFAULT_VIDEO_PARAMS } from "../utils/videoParamsDraft";

describe("AdvancedSchemaFields", () => {
  it("renders dynamic controls only for unknown upstream schema properties", () => {
    const onChange = vi.fn();
    const schema: CatalogsResponse["task_video_schema"] = {
      properties: {
        video_subject: { type: "string", title: "Video Subject" },
        upstream_hd_mode: { type: "boolean", title: "Upstream HD Mode", default: false },
        upstream_quality_tier: {
          title: "Quality Tier",
          enum: ["standard", "ultra"],
          default: "standard",
        },
        upstream_seed: { type: "integer", title: "Seed", default: 42 },
      },
    };

    render(
      <AdvancedSchemaFields
        title="Upstream extra"
        schema={schema}
        params={DEFAULT_VIDEO_PARAMS}
        onChange={onChange}
      />,
    );

    const toggleAccordion = screen.getByRole("button", { name: /Upstream extra \(3\)/i });
    fireEvent.click(toggleAccordion);

    expect(screen.queryByLabelText("Video Subject")).not.toBeInTheDocument();
    const hdSwitch = screen.getByRole("switch", { name: "Upstream HD Mode" });
    fireEvent.click(hdSwitch);
    expect(onChange).toHaveBeenCalledWith({ upstream_hd_mode: true });

    const seedInput = screen.getByLabelText("Seed");
    fireEvent.change(seedInput, { target: { value: "99" } });
    expect(onChange).toHaveBeenCalledWith({ upstream_seed: 99 });
  });
});

describe("settingsMask", () => {
  it("omits unchanged masked secrets and keeps real updates", () => {
    const initial = {
      llm_provider: "moonshot",
      moonshot_api_key: MASK_SENTINEL,
      pexels_api_keys: [MASK_SENTINEL],
    };
    const draft = {
      llm_provider: "openai",
      moonshot_api_key: MASK_SENTINEL,
      pexels_api_keys: "",
      openai_api_key: "sk-new-key",
    };

    const patch = buildDirtySectionPatch(draft, initial, ["pexels_api_keys"]);
    expect(patch).toEqual({
      llm_provider: "openai",
      pexels_api_keys: [],
      openai_api_key: "sk-new-key",
    });
    expect(patch).not.toHaveProperty("moonshot_api_key");
  });
});
