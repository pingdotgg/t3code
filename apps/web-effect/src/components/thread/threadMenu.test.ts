import { assert, describe, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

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
};

const ids = (overrides: Partial<ThreadMenuAccess>) =>
  threadMenuEntries(thread, new Date("2026-12-02T12:00:00Z"), mFallback, {
    ...access,
    ...overrides,
  });

describe("threadMenuEntries", () => {
  it("offers what apps/web offers for the server and session it has", () => {
    // Before the server config loads: no pin, settle, snooze or regenerate; without the opt-out
    // or thread search, no auto-settle or find.
    assert.deepStrictEqual(
      ids({ configLoaded: false, supportsAutoSettleOptOut: false, canFind: false }).map(
        (item) => item.id,
      ),
      ["new-thread-on-branch", "rename", "copy", "project-settings", "archive", "delete"],
    );
    // A session that may not change threads keeps finding, copying and settings only.
    assert.deepStrictEqual(
      ids({ canOperate: false })
        .filter((item) => item.disabled !== true)
        .map((item) => item.id),
      ["find", "new-thread-on-branch", "copy", "project-settings"],
    );
  });
});
