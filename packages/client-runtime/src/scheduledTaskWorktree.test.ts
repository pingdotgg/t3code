import { expect, it } from "vite-plus/test";

import {
  scheduledTaskBaseBranches,
  scheduledTaskWorktreeBaseRef,
} from "./scheduledTaskWorktree.ts";

const ref = (name: string, isDefault = false) => ({ name, isDefault });
const branch = (name: string, isRemote = false) => ({ name, isRemote });

it("keeps a picked base and otherwise uses the project's default branch", () => {
  expect(scheduledTaskWorktreeBaseRef(" release ", [ref("master", true)])).toBe("release");
  expect(scheduledTaskWorktreeBaseRef("feat\u00a0", [ref("main", true)])).toBe("feat\u00a0");
  expect(scheduledTaskWorktreeBaseRef("\u00a0", [ref("main", true)])).toBe("\u00a0");
  expect(scheduledTaskWorktreeBaseRef("", [ref("feature"), ref("master", true)])).toBe("master");
  expect(scheduledTaskWorktreeBaseRef(" ", [ref("origin/develop", true)])).toBe("origin/develop");
});

it("filters local base branches with ref-name whitespace normalization", () => {
  const refs = [
    branch("feature-login"),
    branch("origin/feature-login", true),
    branch("feat/my-feature-v2"),
    branch("feat\u00a0branch"),
    branch("feature-x"),
    branch("main"),
  ];

  expect(scheduledTaskBaseBranches(refs, " feature login ").map((entry) => entry.name)).toEqual([
    "feature-login",
  ]);
  expect(scheduledTaskBaseBranches(refs, "my   feature").map((entry) => entry.name)).toEqual([
    "feat/my-feature-v2",
  ]);
  expect(scheduledTaskBaseBranches(refs, "   ").map((entry) => entry.name)).toEqual([
    "feature-login",
    "feat/my-feature-v2",
    "feat\u00a0branch",
    "feature-x",
    "main",
  ]);
  expect(scheduledTaskBaseBranches(refs, "feat\u00a0").map((entry) => entry.name)).toEqual([
    "feat\u00a0branch",
  ]);
  expect(scheduledTaskBaseBranches(refs, "feature-login").map((entry) => entry.name)).toEqual([
    "feature-login",
  ]);
});
