import type { VcsRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  baseRefChoiceValue,
  buildBaseRefChoices,
  comparisonRefLabel,
  selectedBaseRefItem,
} from "./baseRefChoices";

const ref = (name: string, remoteName?: string) =>
  ({
    name,
    current: false,
    isDefault: false,
    worktreePath: null,
    ...(remoteName === undefined ? {} : { isRemote: true, remoteName }),
  }) as VcsRef;

describe("base ref choices", () => {
  it("selects a slash-named local branch by its full ref, whether or not its remote twin is loaded", () => {
    const loaded = buildBaseRefChoices([ref("origin/topic")], [ref("origin/topic", "origin")]);
    expect(loaded.map((choice) => baseRefChoiceValue(choice, null))).toEqual([
      "refs/heads/origin/topic",
      "origin/topic",
    ]);
    const [notLoaded] = buildBaseRefChoices([ref("origin/topic")], []);
    expect(baseRefChoiceValue(notLoaded!, null)).toBe("refs/heads/origin/topic");
  });

  it.each([
    ["refs/heads/origin/HEAD", "refs/heads/origin/HEAD"],
    ["refs/remotes/origin/HEAD", "origin/HEAD"],
    [undefined, "origin/HEAD"],
  ])("selects the row the server resolved %s to", (resolvedBaseRef, item) => {
    expect(selectedBaseRefItem("origin/HEAD", resolvedBaseRef)).toBe(item);
  });

  it.each([
    ["refs/heads/feature/x", "feature/x"],
    ["refs/heads/origin/topic", "refs/heads/origin/topic"],
    ["refs/remotes/origin/topic", "origin/topic"],
    ["origin/topic", "origin/topic"],
  ])("labels %s as %s", (baseRef, label) => {
    expect(comparisonRefLabel(baseRef, new Set(["origin/topic"]))).toBe(label);
  });
});
