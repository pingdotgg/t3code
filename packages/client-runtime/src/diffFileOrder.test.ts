import { describe, expect, it } from "vite-plus/test";

import { orderDiffFilesForReview } from "./diffFileOrder.ts";

interface TestFile {
  readonly name: string;
  readonly additionLines: ReadonlyArray<string>;
  readonly deletionLines: ReadonlyArray<string>;
}

function file(name: string, additionLines: ReadonlyArray<string> = []): TestFile {
  return { name, additionLines, deletionLines: [] };
}

describe("orderDiffFilesForReview", () => {
  it("keeps both entries of a path that changed type, such as a file replaced by a symlink", () => {
    const deleted = { ...file("AGENTS.md"), additionLines: [], deletionLines: ["# Agents"] };
    const added = file("AGENTS.md", ["CLAUDE.md"]);
    expect(
      orderDiffFilesForReview([file("CLAUDE.md"), deleted, added], (entry) => entry.name),
    ).toEqual([deleted, added, file("CLAUDE.md")]);
  });
});
