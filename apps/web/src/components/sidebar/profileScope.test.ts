import { describe, expect, it } from "vite-plus/test";
import { sidebarProfileScope } from "./profileScope";

const profiles = [
  { id: "default", archived: false, projectIds: ["legacy"] },
  { id: "dev", archived: false, projectIds: ["bot"] },
  { id: "old", archived: true, projectIds: ["archive"] },
];

describe("sidebar profile visibility", () => {
  it("keeps unassigned projects in Default and archived projects out", () => {
    const scope = sidebarProfileScope(profiles, "default");
    expect(["legacy", "new", "bot", "archive"].filter(scope.includes)).toEqual(["legacy", "new"]);
  });
  it("limits the selected profile to its own projects and returns to Default after archiving", () => {
    const scope = sidebarProfileScope(profiles, "dev");
    expect(["legacy", "new", "bot", "archive"].filter(scope.includes)).toEqual(["bot"]);
    const archived = sidebarProfileScope(profiles, "old");
    expect(archived.active?.id).toBe("default");
    expect(archived.includes("archive")).toBe(false);
  });
  it("keeps legacy servers usable without widening an existing non-default selection", () => {
    expect(sidebarProfileScope([], "default").filtered).toBe(false);
    expect(sidebarProfileScope([], "dev").includes("legacy")).toBe(false);
  });
  it("never exposes a project claimed by two profiles", () => {
    const duplicate = [...profiles, { id: "other", archived: false, projectIds: ["bot"] }];
    expect(sidebarProfileScope(duplicate, "dev").includes("bot")).toBe(false);
  });
});
