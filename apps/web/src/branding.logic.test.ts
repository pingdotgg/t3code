import { describe, expect, it } from "vite-plus/test";

import { resolveWindowTitle } from "./branding.logic";

describe("resolveWindowTitle", () => {
  const base = {
    appDisplayName: "T3 Code (Beta)",
    projectTitle: "t3code",
    threadTitle: "Fix titles",
  } as const;

  it("appends the app name to the project and thread", () => {
    expect(resolveWindowTitle(base)).toBe("t3code / Fix titles - T3 Code (Beta)");
  });

  it("falls back to the app name with no open thread", () => {
    expect(resolveWindowTitle({ ...base, threadTitle: null })).toBe("T3 Code (Beta)");
  });

  it("appends the app name to the screen reader title", () => {
    expect(
      resolveWindowTitle({
        ...base,
        screenReader: { threadStatus: "Working" },
      }),
    ).toBe("Working: Fix titles - t3code - T3 Code (Beta)");
  });
});
