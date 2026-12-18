import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef } from "./environment/scoped.ts";
import {
  resolveSideThreadOpenTarget,
  sideThreadKindOf,
  sideThreadOpenIntentOf,
} from "./sideThread.ts";
import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

const parentThreadId = ThreadId.make("parent");
const lineage = (
  overrides: Partial<{
    parentThreadId: ThreadId | null;
    relationshipToParent: "fork" | "subagent" | null;
    sideChat: boolean;
  }>,
) => ({
  lineage: {
    rootThreadId: parentThreadId,
    parentThreadId,
    relationshipToParent: null,
    forkedFrom: null,
    ...overrides,
  },
});

describe("sideThreadKindOf", () => {
  it.each([
    ["a side chat", lineage({ relationshipToParent: "fork", sideChat: true }), "side-chat"],
    ["an app subagent", { ...lineage({ relationshipToParent: "subagent" }) }, "subagent"],
    [
      "a provider's own subagent",
      { ...lineage({ relationshipToParent: "subagent" }), creationSource: "provider" as const },
      "provider-subagent",
    ],
    ["a fork", lineage({ relationshipToParent: "fork" }), null],
  ])("classifies %s", (_name, thread, kind) => {
    expect(sideThreadKindOf(thread as Parameters<typeof sideThreadKindOf>[0])).toBe(kind);
  });
});

describe("resolveSideThreadOpenTarget", () => {
  it.each([
    // preference, intent, panelAvailable, target
    ["panel", "primary", true, "panel"],
    ["panel", "alternate", true, "main"],
    // The context menu names a place, whatever the preference.
    ["panel", "main", true, "main"],
    // With no panel to open in, every way of asking lands on the main view.
    ["panel", "primary", false, "main"],
  ] as const)(
    "prefers %s, asked %s, panel %s: opens in %s",
    (preference, intent, panelAvailable, target) => {
      expect(resolveSideThreadOpenTarget({ preference, intent, panelAvailable })).toBe(target);
    },
  );
});

describe("sideThreadOpenIntentOf", () => {
  const plain = { metaKey: false, ctrlKey: false, button: 0 };

  it("takes the platform's modifier and the middle button as the other place", () => {
    expect(sideThreadOpenIntentOf(plain, true)).toBe("primary");
    expect(sideThreadOpenIntentOf({ ...plain, metaKey: true }, true)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, ctrlKey: true }, false)).toBe("alternate");
    expect(sideThreadOpenIntentOf({ ...plain, button: 1 }, false)).toBe("alternate");
    // A key press has no button.
    expect(sideThreadOpenIntentOf({ metaKey: true, ctrlKey: false }, true)).toBe("alternate");
  });
});

describe("makeUnconfirmedSideChatForks", () => {
  const memoryStorage = () => {
    const map = new Map<string, string>();
    return {
      map,
      storage: () => ({
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
          map.set(key, value);
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      }),
    };
  };
  const parent = scopeThreadRef(EnvironmentId.make("env-1"), parentThreadId);
  const targetThreadId = ThreadId.make("side-1");
  const forkCommandId = CommandId.make("fork-cmd-1");
  const turn = {
    commandId: CommandId.make("turn-cmd-1"),
    messageId: MessageId.make("msg-1"),
  };

  it("drops an unconfirmed fork without a turn when its shell has started", () => {
    const { storage } = memoryStorage();
    const forks = makeUnconfirmedSideChatForks(storage);
    forks.write(parent, { targetThreadId, commandId: forkCommandId });

    expect(forks.readReusable(parent, () => ({ latestRun: "r1", latestUserMessageAt: null }))).toBe(
      null,
    );
    expect(forks.readReusable(parent, () => null)).toBe(null);
  });

  it("opens an already-started side chat when its turn outcome was unknown", () => {
    const { storage } = memoryStorage();
    const forks = makeUnconfirmedSideChatForks(storage);
    forks.write(parent, { targetThreadId, commandId: forkCommandId, turn });

    // Before the shell shows the turn, retry reuses the same target and turn ids.
    expect(
      forks.readReusable(parent, () => ({ latestRun: null, latestUserMessageAt: null })),
    ).toEqual({
      _tag: "reuse",
      fork: { targetThreadId, commandId: forkCommandId, turn },
    });

    // Reload preserves the pending turn record.
    const reloaded = makeUnconfirmedSideChatForks(storage);
    expect(reloaded.readReusable(parent, () => null)).toEqual({
      _tag: "reuse",
      fork: { targetThreadId, commandId: forkCommandId, turn },
    });

    // Once the shell shows the turn started, retry opens it instead of forking a duplicate.
    expect(
      reloaded.readReusable(parent, () => ({ latestRun: "r1", latestUserMessageAt: null })),
    ).toEqual({
      _tag: "open",
      targetThreadId,
    });
    // Opening clears the record so a later side chat forks normally.
    expect(reloaded.readReusable(parent, () => null)).toBe(null);
  });
});
