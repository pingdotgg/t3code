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
  it("keeps a local branch and a remote ref with the same name apart", () => {
    const choices = buildBaseRefChoices([ref("origin/topic")], [ref("origin/topic", "origin")]);
    expect(choices.map((choice) => baseRefChoiceValue(choice, null))).toEqual([
      "refs/heads/origin/topic",
      "origin/topic",
    ]);
  });

  it.each([
    ["refs/heads/origin/HEAD", "refs/heads/origin/HEAD"],
    ["refs/remotes/origin/HEAD", "origin/HEAD"],
    [undefined, "origin/HEAD"],
  ])("selects the row the server resolved %s to", (resolvedBaseRef, item) => {
    expect(selectedBaseRefItem("origin/HEAD", resolvedBaseRef)).toBe(item);
  });
});
