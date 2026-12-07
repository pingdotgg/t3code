import { assert, describe, it } from "@effect/vitest";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";

import { closedViewKey, type ClosedView, ownerKey } from "../panel/closedViews.ts";
import {
  previewForwardedShortcuts,
  reopenDestination,
  reopenOwnerStateOf,
  withDraftOwner,
} from "./reopenClosedView.ts";

describe("preview forwarded shortcuts", () => {
  it("forward Reopen Closed Tab only while there is something to reopen, as apps/web", () => {
    const reopens = (hasHistory: boolean) =>
      previewForwardedShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, false, hasHistory).filter(
        (entry) => entry.command === "view.reopenClosed",
      );
    assert.deepInclude(reopens(true)[0]?.shortcut, { key: "t", shiftKey: true, modKey: true });
    assert.deepStrictEqual(reopens(false), []);
    // The guest's own panel and browser chords come back too.
    assert.isTrue(
      previewForwardedShortcuts(DEFAULT_RESOLVED_KEYBINDINGS, false, false).some(
        (entry) => entry.command === "preview.find",
      ),
    );
  });
});

describe("reopen owner state", () => {
  const env = EnvironmentId.make("local");
  const owner = { _tag: "Thread" as const, environmentId: env, threadId: ThreadId.make("old") };
  const tabOf = (surface: Extract<ClosedView, { _tag: "PanelTab" }>["surface"]): ClosedView => {
    const view = { _tag: "PanelTab" as const, owner, surface };
    return { ...view, id: closedViewKey(view) };
  };
  const files = tabOf({ id: "files", kind: "files", path: "", revealLine: 0 });
  const sideChat = tabOf({
    id: "thread:side",
    kind: "thread",
    path: ThreadId.make("side"),
    revealLine: 0,
  });
  const context = {
    catalogReady: true,
    environments: [env],
    liveEnvironments: [env],
    threads: [
      { environmentId: env, threadId: ThreadId.make("other"), projectId: ProjectId.make("p") },
    ],
    openPanels: [],
  };

  it("an owner the shell leaves out counts until its family says, as apps/web", () => {
    const state = (families: ReadonlyMap<string, ReadonlyArray<ThreadId> | null>) =>
      reopenOwnerStateOf(context, new Set(), families);
    const key = ownerKey(owner);
    assert.isTrue(state(new Map())(files).ownerExists);
    assert.isTrue(state(new Map([[key, [ThreadId.make("old")]]]))(files).ownerExists);
    assert.isFalse(state(new Map([[key, []]]))(files).ownerExists);
    // A side chat the family no longer has is gone.
    assert.isFalse(state(new Map([[key, [ThreadId.make("old")]]]))(sideChat).sideChatExists);
    assert.isTrue(
      state(new Map([[key, [ThreadId.make("old"), ThreadId.make("side")]]]))(sideChat)
        .sideChatExists,
    );
  });
});

describe("a draft's closed tabs", () => {
  it("reopen under the draft whose thread apps/web kept them by, on the draft's page", () => {
    const owner = {
      _tag: "Thread" as const,
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("draft-thread"),
    };
    const tab = {
      _tag: "PanelTab" as const,
      owner,
      surface: { id: "diff", kind: "diff" as const, path: "", revealLine: 0 },
    };
    const view: ClosedView = { ...tab, id: closedViewKey(tab) };
    const sessions = [
      { draftId: "draft-1", environmentId: owner.environmentId, threadId: owner.threadId },
    ];
    const upgraded = withDraftOwner(sessions)(view);
    assert.deepStrictEqual(upgraded._tag === "PanelTab" ? upgraded.owner : null, {
      _tag: "Draft",
      draftId: "draft-1",
      environmentId: owner.environmentId,
      threadId: owner.threadId,
    });
    // Same entry: the draft's panel takes it back under the same key.
    assert.strictEqual(upgraded.id, view.id);
    assert.strictEqual(reopenDestination(upgraded)._tag, "Draft");
    // Once sent, the draft is gone and the tab belongs to its thread.
    assert.strictEqual(withDraftOwner([])(view), view);
  });
});
