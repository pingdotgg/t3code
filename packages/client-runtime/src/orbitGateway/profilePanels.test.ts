import { describe, expect, it } from "vite-plus/test";
import {
  PANELS_SECTION,
  PROFILE_LIMITS,
  effectivePanelUrl,
  panelsForPlatform,
  parseProfilePanels,
} from "./profileDocument.ts";

describe("profileDocument panels section", () => {
  it("parses valid panels, skips unsafe URLs and duplicate IDs, and filters by platform", () => {
    expect(PANELS_SECTION).toBe("panels");
    expect(PROFILE_LIMITS.panels).toBe(32);

    const parsed = parseProfilePanels({
      schema: 1,
      items: [
        {
          id: "orbit",
          name: "Orbit",
          url: "https://orbit-panel.orbit",
          previewUrl: "https://feat-ui.orbit-panel.test",
          orbitProject: "orbit-panel",
          icon: "orbit",
          needsProject: false,
          platforms: ["desktop", "mobile"],
          capabilities: ["orbit.gateway", "api.send", "orbit.gateway"],
          tools: [
            {
              name: "orbit_navigate",
              description: "Switch Orbit view",
              inputSchema: { type: "object" },
            },
          ],
        },
        {
          id: "phone-widget",
          name: "Phone Widget",
          url: "https://phone.orbit",
          platforms: ["mobile"],
        },
        {
          id: "mac-only",
          name: "Mac Only",
          url: "http://127.0.0.1:5183",
          platforms: ["desktop"],
        },
        {
          id: "all-default",
          name: "Universal",
          url: "https://universal.orbit",
        },
        {
          id: "orbit",
          name: "Duplicate ID skipped",
          url: "https://dup.orbit",
        },
        {
          id: "bad-js",
          name: "Unsafe",
          url: "javascript:alert(1)",
        },
        {
          id: "bad-http",
          name: "Non-loopback HTTP",
          url: "http://example.com",
        },
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.items.map((p) => p.id)).toEqual([
      "orbit",
      "phone-widget",
      "mac-only",
      "all-default",
    ]);
    expect(panelsForPlatform(parsed, "mobile").map((p) => p.id)).toEqual([
      "orbit",
      "phone-widget",
      "all-default",
    ]);
    expect(panelsForPlatform(parsed, "desktop").map((p) => p.id)).toEqual([
      "orbit",
      "mac-only",
      "all-default",
    ]);
    expect(parsed?.items[0]?.orbitProject).toBe("orbit-panel");
    expect(parsed?.items[0]?.previewUrl).toBe("https://feat-ui.orbit-panel.test");
    expect(parsed?.items[0]?.capabilities).toEqual(["orbit.gateway"]);
    expect(effectivePanelUrl(parsed!.items[0]!)).toBe("https://feat-ui.orbit-panel.test");
    expect(effectivePanelUrl(parsed!.items[3]!)).toBe("https://universal.orbit");
  });

  it("returns null for invalid envelopes", () => {
    expect(parseProfilePanels(null)).toBeNull();
    expect(parseProfilePanels({ schema: "1", items: [] })).toBeNull();
    expect(parseProfilePanels({ schema: 1, items: {} })).toBeNull();
  });
});
