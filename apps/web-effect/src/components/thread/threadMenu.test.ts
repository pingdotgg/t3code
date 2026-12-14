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
  canContinueElsewhere: false,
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
      [
        "new-thread-on-branch",
        "rename",
        "copy-thread",
        "copy",
        "project-settings",
        "archive",
        "delete",
      ],
    );
    // A session that may not change threads keeps finding, copying and settings only.
    assert.deepStrictEqual(
      ids({ canOperate: false })
        .filter((item) => item.disabled !== true)
        .map((item) => item.id),
      ["find", "new-thread-on-branch", "copy-thread", "copy", "project-settings"],
    );
  });

  it("offers Continue on another machine… where the thread can move, but not while it runs", () => {
    const row = (overrides: Partial<ThreadMenuAccess>, status: "idle" | "running" = "idle") =>
      threadMenuEntries({ ...thread, status }, new Date("2026-12-02T12:00:00Z"), mFallback, {
        ...access,
        ...overrides,
      }).find((item) => item.id === "continue-elsewhere");
    assert.isUndefined(row({}));
    assert.deepStrictEqual(row({ canContinueElsewhere: true }), {
      id: "continue-elsewhere",
      label: "Continue on another machine…",
      icon: "monitor-up",
      disabled: false,
    });
    assert.isTrue(row({ canContinueElsewhere: true }, "running")?.disabled);
  });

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
