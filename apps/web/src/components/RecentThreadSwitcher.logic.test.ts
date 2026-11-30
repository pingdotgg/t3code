import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildRecentThreadItems,
  hasHeldPrimaryModifier,
  isHoldModifierReleased,
  recordRecentThreadVisit,
  resolveThreadCandidateOpenedAt,
  revealRecentThreadSwitcher,
  startRecentThreadSwitcher,
  stepRecentThreadSwitcher,
  type RecentThreadCandidate,
} from "./RecentThreadSwitcher.logic";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");

function candidate(
  id: string,
  title: string,
  overrides: Partial<Pick<RecentThreadCandidate, "openedAt" | "updatedAt">> = {},
): RecentThreadCandidate {
  return {
    key: `${ENV_ID}:${id}`,
    environmentId: ENV_ID,
    threadId: ThreadId.make(id),
    projectId: PROJECT_ID,
    title,
    providerInstanceId: PROVIDER_INSTANCE_ID,
    openedAt: overrides.openedAt ?? 0,
    updatedAt: overrides.updatedAt ?? 0,
  };
}

describe("RecentThreadSwitcher.logic", () => {
  it("records thread visits in deduplicated MRU order up to the limit", () => {
    const first = recordRecentThreadVisit([], "env-1:a", 3);
    expect(first).toEqual(["env-1:a"]);
    expect(recordRecentThreadVisit(first, "env-1:a", 3)).toBe(first);

    const second = recordRecentThreadVisit(first, "env-1:b", 3);
    const third = recordRecentThreadVisit(second, "env-1:c", 3);
    const promoted = recordRecentThreadVisit(third, "env-1:a", 3);
    expect(promoted).toEqual(["env-1:a", "env-1:c", "env-1:b"]);

    const capped = recordRecentThreadVisit(promoted, "env-1:d", 3);
    expect(capped).toEqual(["env-1:d", "env-1:a", "env-1:c"]);
  });

  it("orders current thread first, then session MRU history, then recency fallback", () => {
    const threads = [
      candidate("a", "Alpha", { openedAt: 100, updatedAt: 100 }),
      candidate("b", "Beta", { openedAt: 500, updatedAt: 500 }),
      candidate("c", "Gamma", { openedAt: 300, updatedAt: 300 }),
      candidate("d", "Delta", { openedAt: 300, updatedAt: 400 }),
    ];

    const items = buildRecentThreadItems({
      threads,
      visitHistory: ["env-1:missing", "env-1:a"],
      currentThreadKey: "env-1:c",
    });

    expect(items.map((item) => item.threadId)).toEqual(["c", "a", "b", "d"]);
  });

  it("starts on the previous thread when viewing a thread, and on the latest when away", () => {
    const items = [candidate("a", "Alpha"), candidate("b", "Beta"), candidate("c", "Gamma")];
    const ctrl = { ctrlKey: true, metaKey: false, altKey: false };

    expect(
      startRecentThreadSwitcher({
        items: [items[0]!],
        currentThreadKey: items[0]!.key,
        direction: "next",
        holdModifiers: ctrl,
      }),
    ).toBeNull();

    const fromCurrentNext = startRecentThreadSwitcher({
      items,
      currentThreadKey: items[0]!.key,
      direction: "next",
      holdModifiers: ctrl,
    });
    expect(fromCurrentNext).toMatchObject({ selectedIndex: 1, visible: false });

    const fromCurrentPrevious = startRecentThreadSwitcher({
      items,
      currentThreadKey: items[0]!.key,
      direction: "previous",
      holdModifiers: ctrl,
    });
    expect(fromCurrentPrevious).toMatchObject({ selectedIndex: 2, visible: false });

    const fromSettings = startRecentThreadSwitcher({
      items,
      currentThreadKey: null,
      direction: "next",
      holdModifiers: ctrl,
    });
    expect(fromSettings).toMatchObject({ selectedIndex: 0, visible: false });
  });

  it("steps cyclically and reveals the switcher immediately on step or reveal", () => {
    const items = [candidate("a", "Alpha"), candidate("b", "Beta"), candidate("c", "Gamma")];
    const initial = startRecentThreadSwitcher({
      items,
      currentThreadKey: items[0]!.key,
      direction: "next",
      holdModifiers: { ctrlKey: true, metaKey: false, altKey: false },
    })!;

    const revealed = revealRecentThreadSwitcher(initial);
    expect(revealed.visible).toBe(true);
    expect(revealRecentThreadSwitcher(revealed)).toBe(revealed);

    const stepped = stepRecentThreadSwitcher(initial, "next");
    expect(stepped).toMatchObject({ selectedIndex: 2, visible: true });

    const wrappedForward = stepRecentThreadSwitcher(stepped, "next");
    expect(wrappedForward.selectedIndex).toBe(0);

    const wrappedBackward = stepRecentThreadSwitcher(wrappedForward, "previous");
    expect(wrappedBackward.selectedIndex).toBe(2);
  });

  it("tracks primary hold modifiers without treating Shift release as a commit", () => {
    const ctrlOnly = { ctrlKey: true, metaKey: false, altKey: false };
    expect(hasHeldPrimaryModifier(ctrlOnly)).toBe(true);
    expect(hasHeldPrimaryModifier({ ctrlKey: false, metaKey: false, altKey: false })).toBe(false);

    expect(
      isHoldModifierReleased(ctrlOnly, {
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        key: "Shift",
      }),
    ).toBe(false);
    expect(
      isHoldModifierReleased(ctrlOnly, {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        key: "Control",
      }),
    ).toBe(true);
    expect(
      isHoldModifierReleased(ctrlOnly, {
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        key: "Control",
      }),
    ).toBe(true);
  });

  it("resolves opened timestamp from server opens, lastVisitedAt, and local opens", () => {
    expect(
      resolveThreadCandidateOpenedAt(
        {
          opens: { openedAt: 1_000 },
          lastVisitedAt: "2026-01-01T00:00:05.000Z",
        },
        500,
      ),
    ).toBe(Date.parse("2026-01-01T00:00:05.000Z"));
  });
});
