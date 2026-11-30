import type { VcsRef } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { baseRefChoiceValue, buildBaseRefChoices, selectedBaseRefItem } from "./baseRefChoices";

const ref = (name: string, remoteName?: string) =>
  ({
    name,
    current: false,
    isDefault: false,
    worktreePath: null,
    ...(remoteName === undefined ? {} : { isRemote: true, remoteName }),
  }) as VcsRef;

describe("base ref choices", () => {
  it("qualifies a local branch only when a remote ref has the same name", () => {
    const remotes = [ref("origin/topic", "origin")];
    const remoteNames = new Set(remotes.map((remote) => remote.name));
    const choices = buildBaseRefChoices([ref("origin/topic"), ref("feature/x")], remotes);
    expect(choices.map((choice) => baseRefChoiceValue(choice, null, remoteNames))).toEqual([
      "refs/heads/origin/topic",
      "feature/x",
      "origin/topic",
    ]);
  });

  it.each([
    ["origin/HEAD", "refs/heads/origin/HEAD", "refs/heads/origin/HEAD"],
    ["origin/HEAD", "refs/remotes/origin/HEAD", "origin/HEAD"],
    ["origin/HEAD", undefined, "origin/HEAD"],
    ["feature/x", "refs/heads/feature/x", "feature/x"],
  ])("selects the row for %s resolved to %s", (selected, resolvedBaseRef, item) => {
    expect(selectedBaseRefItem(selected, resolvedBaseRef, new Set(["origin/HEAD"]))).toBe(item);
  });
});
