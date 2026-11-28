import { describe, expect, it } from "vite-plus/test";

import { searchSettings } from "../components/settings/settingsSearch";

describe("fork settings search entries", () => {
  it("finds the companion pet and empty chat animation rows", () => {
    expect(searchSettings("companion pet")[0]?.id).toBe("companion-pet");
    expect(searchSettings("mood").map((item) => item.id)).toContain("companion-pet");
    expect(searchSettings("empty chat animation")[0]?.id).toBe("empty-chat-animation");
    expect(searchSettings("logo").map((item) => item.id)).toContain("empty-chat-animation");
  });
});
