import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  ARC_SPACE_COLORS,
  cycleArcSpaceKey,
  findSpaceKeyForMemberProject,
  formatSpaceWorkspacePath,
  reorderArcSpaces,
  resolveActiveArcSpaceKey,
  resolveArcSpaceColor,
} from "./arcSpaces";

function makeSpace(
  projectKey: string,
  displayName: string,
  memberIds: string[],
  projectIcon?: { kind: "lucide"; name: string; color: "emerald" | "purple" | "blue" } | null,
) {
  return {
    projectKey,
    displayName,
    projectIcon: projectIcon ?? null,
    memberProjectRefs: memberIds.map((id) => ({
      environmentId: EnvironmentId.make("local"),
      projectId: ProjectId.make(id),
    })),
  };
}

describe("arcSpaces helpers", () => {
  it("prefers custom user color override, then projectIcon color, then deterministic identity", () => {
    const space = makeSpace("p1", "clip", ["p1"], {
      kind: "lucide",
      name: "film",
      color: "purple",
    });

    expect(resolveArcSpaceColor(space, { p1: "cyan" }).id).toBe("cyan");
    expect(resolveArcSpaceColor(space, {}).id).toBe("purple");

    const plainSpace = makeSpace("p2", "deskwell-supply", ["p2"]);
    const resolved = resolveArcSpaceColor(plainSpace, {});
    expect(ARC_SPACE_COLORS.some((c) => c.id === resolved.id)).toBe(true);
    expect(resolveArcSpaceColor(plainSpace, {}).id).toBe(resolved.id);
  });

  it("resolves active space from explicit scope, explicitAll, active thread, or first space", () => {
    const spaces = [
      makeSpace("space-a", "Alpha", ["proj-a"]),
      makeSpace("space-b", "Beta", ["proj-b"]),
    ];

    expect(
      resolveActiveArcSpaceKey({
        spaces,
        chosenScopeKeys: ["space-b"],
        explicitAll: false,
        activeThreadProjectKey: "local:proj-a",
      }),
    ).toBe("space-b");

    expect(
      resolveActiveArcSpaceKey({
        spaces,
        chosenScopeKeys: [],
        explicitAll: true,
        activeThreadProjectKey: "local:proj-a",
      }),
    ).toBeNull();

    expect(
      resolveActiveArcSpaceKey({
        spaces,
        chosenScopeKeys: [],
        explicitAll: false,
        activeThreadProjectKey: "local:proj-b",
      }),
    ).toBe("space-b");

    expect(
      resolveActiveArcSpaceKey({
        spaces,
        chosenScopeKeys: [],
        explicitAll: false,
        activeThreadProjectKey: null,
      }),
    ).toBe("space-a");
  });

  it("cycles cleanly across spaces with wrap-around", () => {
    const keys = ["a", "b", "c"];
    expect(cycleArcSpaceKey(keys, "a", "next")).toBe("b");
    expect(cycleArcSpaceKey(keys, "c", "next")).toBe("a");
    expect(cycleArcSpaceKey(keys, "a", "previous")).toBe("c");
    expect(cycleArcSpaceKey(keys, null, "next")).toBe("a");
    expect(cycleArcSpaceKey(keys, null, "previous")).toBe("c");
    expect(cycleArcSpaceKey([], null, "next")).toBeNull();
  });

  it("reorders spaces by dropping one space onto another", () => {
    const spaces = [
      makeSpace("space-a", "Alpha", ["proj-a"]),
      makeSpace("space-b", "Beta", ["proj-b"]),
      makeSpace("space-c", "Gamma", ["proj-c"]),
    ];
    expect(reorderArcSpaces(spaces, "space-c", "space-a")).toEqual([
      "space-c",
      "space-a",
      "space-b",
    ]);
    expect(reorderArcSpaces(spaces, "space-a", "space-c")).toEqual([
      "space-b",
      "space-a",
      "space-c",
    ]);
  });

  it("finds owning space key for a member project ref", () => {
    const spaces = [
      makeSpace("space-a", "Alpha", ["proj-a1", "proj-a2"]),
      makeSpace("space-b", "Beta", ["proj-b"]),
    ];
    expect(findSpaceKeyForMemberProject(spaces, "local:proj-a2")).toBe("space-a");
    expect(findSpaceKeyForMemberProject(spaces, "local:proj-b")).toBe("space-b");
    expect(findSpaceKeyForMemberProject(spaces, "local:unknown")).toBeNull();
  });

  it("formats home directory paths with tilde", () => {
    expect(formatSpaceWorkspacePath("/Users/emer/Downloads/clip")).toBe("~/Downloads/clip");
    expect(formatSpaceWorkspacePath("/home/dev/repo")).toBe("~/repo");
    expect(formatSpaceWorkspacePath("/opt/app")).toBe("/opt/app");
    expect(formatSpaceWorkspacePath(null)).toBeNull();
  });
});
