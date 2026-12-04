import type { VcsStatusResult } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { compactMenuBranchLabel, compactMenuStatus } from "./ThreadGitControls.logic";

function makeStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/abc😀-long-branch-name-😀-for-menus")).toBe(
    "feature/abc…-for-menus",
  );
});

it.each([
  [
    "ZWJ sequence at the head cut",
    "a".repeat(10) + "\u{1f469}\u200d\u{1f4bb}" + "z".repeat(20),
    "aaaaaaaaaa…zzzzzzzzzzz",
  ],
  ["skin tone at the tail cut", "a".repeat(20) + "👍🏽" + "z".repeat(9), "aaaaaaaaaaaa…zzzzzzzzz"],
])("omits a split emoji: %s", (_description, branch, expected) => {
  expect(compactMenuBranchLabel(branch)).toBe(expected);
});

it("keeps flag emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/ab🇺🇸-12345678901234567890")).toBe(
    "feature/ab…01234567890",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸123456789")).toBe(
    "feature/1234…123456789",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸\u{1D165}1234567")).toBe(
    "feature/1234…1234567",
  );
});

it("keeps combining marks with their letter at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("t3/परीक्षणशाखाबदलावनयापेजसंपादकमनक")).toBe("t3/परीक्षणशा…जसंपादकमनक");
  expect(compactMenuBranchLabel("t3/abcdefghe\u0301-ijklmnopqrstuvwxyz")).toBe(
    "t3/abcdefgh…pqrstuvwxyz",
  );
  expect(compactMenuBranchLabel("t3/abcdefgha\u0302\u0309\u0301pqrstuvwxy")).toBe(
    "t3/abcdefgh…pqrstuvwxy",
  );
});

it("uses workingTree.fileCount in compactMenuStatus when files are omitted", () => {
  expect(
    compactMenuStatus(
      makeStatus({
        hasWorkingTreeChanges: true,
        aheadCount: 2,
        workingTree: {
          files: [],
          filesOmitted: true,
          fileCount: 3,
          insertions: 12,
          deletions: 4,
        },
      }),
    ),
  ).toBe("3 changed · 2 ahead");
});

it("falls back to workingTree.files.length in compactMenuStatus when fileCount is absent", () => {
  expect(
    compactMenuStatus(
      makeStatus({
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            { path: "a.ts", insertions: 1, deletions: 0 },
            { path: "b.ts", insertions: 2, deletions: 1 },
          ],
          insertions: 3,
          deletions: 1,
        },
      }),
    ),
  ).toBe("2 changed");
  expect(compactMenuStatus(makeStatus())).toBe("Clean");
});
