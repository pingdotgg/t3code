import { describe, expect, it } from "vite-plus/test";

import { projectEntryPath, projectPanelPath } from "./projectEntryPath.ts";

describe("projectPanelPath", () => {
  it("keeps entries under a folder literally named ~ workspace-relative", () => {
    expect(projectPanelPath("~/notes.txt")).toBe("./~/notes.txt");
    expect(projectPanelPath("~\\notes.txt")).toBe("./~\\notes.txt");
    expect(projectPanelPath("src/notes.txt")).toBe("src/notes.txt");
    expect(projectEntryPath(projectPanelPath("~/notes.txt"))).toBe("~/notes.txt");
    expect(projectEntryPath("./src/notes.txt")).toBe("./src/notes.txt");
  });
});
