import { assert, describe, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { threadMenuEntries, type ThreadMenuAccess } from "./threadMenu.ts";

const thread = {
  title: "Find things",
  status: "idle" as const,
  model: "",
  interactionMode: "default" as const,
  runtimeMode: "full-access" as const,
  branch: "feature/find",
  updatedAt: "",
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
};

const access: ThreadMenuAccess = {
  canFind: true,
  configLoaded: true,
  supportsAutoSettleOptOut: true,
  canOperate: true,
  canMoveWorkspace: false,
  canContinueElsewhere: false,
};

const ids = (overrides: Partial<ThreadMenuAccess>) =>
  threadMenuEntries(thread, new Date("2026-12-02T12:00:00Z"), mSource, {
    ...access,
    ...overrides,
  });

describe("threadMenuEntries", () => {
  it("shows the open thread's shortcuts beside their actions, as apps/web (#53166)", () => {
    const details = (overrides: Partial<ThreadMenuAccess>) =>
      Object.fromEntries(
        ids(overrides)
          .filter((item) => item.detail !== undefined)
          .map((item) => [item.id, item.detail]),
      );
    assert.deepStrictEqual(details({}), {});
    assert.deepStrictEqual(
      details({
        shortcutLabel: (command) =>
          command === "thread.pin" ? "⌘⇧P" : command === "thread.settle" ? "⌘⇧S" : null,
      }),
      { pin: "⌘⇧P", settle: "⌘⇧S" },
    );
  });
});
