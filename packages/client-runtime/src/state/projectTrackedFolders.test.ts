import { PROJECT_TRACKED_FOLDERS_MAX } from "@t3tools/contracts/project";
import { describe, expect, it } from "vite-plus/test";

import { appendTrackedFolders, isTrackedFolderLimitReached } from "./projectTrackedFolders.ts";

describe("appendTrackedFolders", () => {
  it("keeps tracked folders a scan did not return and skips ones already tracked", () => {
    expect(
      appendTrackedFolders(
        [
          { path: "/elsewhere/tools", name: "tools" },
          { path: "/work/api", name: "API" },
        ],
        [
          { path: "/work/api", name: "api" },
          { path: "/work/web", name: "web" },
        ],
      ),
    ).toEqual([
      { path: "/elsewhere/tools", name: "tools" },
      { path: "/work/api", name: "API" },
      { path: "/work/web", name: "web" },
    ]);
  });
});

describe("isTrackedFolderLimitReached", () => {
  it("ignores discovered folders when checking the added-folder limit", () => {
    const discovered = Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX }, () => ({
      discovered: true,
    }));
    expect(isTrackedFolderLimitReached(discovered)).toBe(false);

    const mixed = [
      ...Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX - 1 }, () => ({})),
      { discovered: true },
    ];
    expect(isTrackedFolderLimitReached(mixed)).toBe(false);

    const atLimit = Array.from({ length: PROJECT_TRACKED_FOLDERS_MAX }, () => ({}));
    expect(isTrackedFolderLimitReached(atLimit)).toBe(true);
  });
});
