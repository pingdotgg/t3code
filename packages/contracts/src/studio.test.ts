import { describe, expect, it } from "vite-plus/test";

import { isStudioWorkspaceRelativePath, studioApp, studioAppSignsIn } from "./studio.ts";

describe("studioAppSignsIn", () => {
  it("signs in only the company FigCraft build", () => {
    const figcraft = studioApp("figcraft");
    expect(studioAppSignsIn({ ...figcraft, version: "0.21.0" })).toBe(false);
    expect(studioAppSignsIn({ ...figcraft, version: "0.18.1-tf.1" })).toBe(true);
    expect(studioAppSignsIn({ ...studioApp("photocraft"), version: "0.24.6-tf.1" })).toBe(false);
    expect(studioAppSignsIn(figcraft)).toBe(true);
  });
});

describe("isStudioWorkspaceRelativePath", () => {
  it.each(["assets/logo.svg", "logo.svg", "a/b..c/d.png", "art\\logo.svg"])("takes %s", (path) => {
    expect(isStudioWorkspaceRelativePath(path)).toBe(true);
  });

  it.each([
    "",
    "/etc/logo.svg",
    "\\\\server\\share\\logo.svg",
    "~/Pictures/logo.svg",
    "C:/Users/logo.svg",
    "c:\\logo.svg",
    "../logo.svg",
    "assets/../../logo.svg",
    "assets\\..\\logo.svg",
    "assets/..",
  ])("refuses %s", (path) => {
    expect(isStudioWorkspaceRelativePath(path)).toBe(false);
  });
});
