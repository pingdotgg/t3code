import { expect, it } from "vite-plus/test";

import {
  scheduledTaskRuntimeModeChoices,
  scheduledTaskRuntimeModeCwd,
  scheduledTaskRuntimeModeNotice,
} from "./scheduledTaskRuntimeMode.ts";

const task = { threadId: null, checkoutPath: " /checkout " };

it.each([
  [{ ...task, workspace: "worktree" }, "/project"],
  [{ ...task, workspace: "existing_worktree" }, "/checkout"],
  [{ ...task, workspace: "existing_worktree", checkoutPath: " " }, null],
  [{ ...task, workspace: "root", threadId: "thread" }, null],
] as const)("checks permissions in the folder runs use: %o", (input, cwd) => {
  expect(scheduledTaskRuntimeModeCwd(input, "/project")).toBe(cwd);
});

it.each([
  ["auto", ["approval-required"], /^The provider does not offer this mode/],
  ["auto", undefined, /^This project's Claude settings turn auto mode off/],
  ["full-access", [], /^$/],
] as const)("says why runs cannot use %s when the provider offers %o", (mode, offered, notice) => {
  const limits = [{ mode: "auto", reason: "project-settings" }] as const;
  expect(scheduledTaskRuntimeModeNotice(mode, offered, limits) ?? "").toMatch(notice);
});

it("keeps the task's permissions in the menu and says why runs cannot use them", () => {
  const choices = [
    { mode: "approval-required", label: "Supervised" },
    { mode: "auto", label: "Auto" },
  ] as const;
  expect(scheduledTaskRuntimeModeChoices(choices, "auto", ["approval-required"], [])).toEqual([
    choices[0],
    { ...choices[1], notice: expect.stringMatching(/^The provider does not offer this mode/) },
  ]);
});
