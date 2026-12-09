import { describe, expect, it } from "vite-plus/test";

import { outputDirectoryFrom, savedDates } from "./dailyUpdates.logic.ts";

describe("outputDirectoryFrom", () => {
  it("reads output.directory and expands ~", () => {
    expect(outputDirectoryFrom('{"output":{"directory":"/d/updates"}}', "/home/r")).toBe(
      "/d/updates",
    );
    expect(outputDirectoryFrom('{"output":{"directory":"~/updates"}}', "/home/r")).toBe(
      "/home/r/updates",
    );
  });

  it("is null for broken JSON or a missing directory", () => {
    expect(outputDirectoryFrom("{", "/h")).toBeNull();
    expect(outputDirectoryFrom('{"output":{}}', "/h")).toBeNull();
    expect(outputDirectoryFrom('{"output":{"directory":"  "}}', "/h")).toBeNull();
  });
});

describe("savedDates", () => {
  it("lists dated markdown files newest first, skipping latest and README", () => {
    expect(
      savedDates([
        "2026-11-12.md",
        "2026-11-12.json",
        "2026-11-17.md",
        "latest.md",
        "README.md",
        "notes.md",
      ]),
    ).toEqual(["2026-11-17", "2026-11-12"]);
  });
});
