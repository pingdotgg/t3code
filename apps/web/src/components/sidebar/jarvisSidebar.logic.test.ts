import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type PluginThreadCards } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  earlierJarvisThreadKeys,
  formatJarvisDay,
  jarvisRowDay,
  jarvisWaitingCount,
} from "./jarvisSidebar.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");

function shell(
  id: string,
  tags: ReadonlyArray<string> | undefined,
  overrides: {
    readonly environmentId?: EnvironmentId;
    readonly pinnedAt?: string | null;
    readonly settledOverride?: "settled" | "active" | null;
  } = {},
) {
  return {
    environmentId: overrides.environmentId ?? local,
    id: ThreadId.make(id),
    pinnedAt: overrides.pinnedAt ?? null,
    settledOverride: overrides.settledOverride ?? null,
    source: tags === undefined ? {} : { tags },
  };
}

const key = (environmentId: EnvironmentId, id: string) =>
  scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));

const PINNED = "2026-12-01T06:00:00.000Z";

describe("earlierJarvisThreadKeys", () => {
  it("lists yesterday's unpinned thread and not the pinned today thread", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("yesterday", ["jarvis", "jarvis:2026-11-30"]),
    ]);
    expect([...keys]).toEqual([key(local, "yesterday")]);
  });

  it("keeps an unpinned thread with the newest day out", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"]),
      shell("yesterday", ["jarvis", "jarvis:2026-11-30"]),
    ]);
    expect([...keys]).toEqual([key(local, "yesterday")]);
  });

  it("keeps a pinned earlier thread in the pinned section", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("yesterday", ["jarvis", "jarvis:2026-11-30"], { pinnedAt: PINNED }),
    ]);
    expect(keys.size).toBe(0);
  });

  it("leaves a thread the owner un-settled where they put it", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("yesterday", ["jarvis", "jarvis:2026-11-30"], { settledOverride: "active" }),
      shell("before", ["jarvis", "jarvis:2026-11-29"], { settledOverride: "settled" }),
    ]);
    expect([...keys]).toEqual([key(local, "before")]);
  });

  it("ignores threads tagged with anything but exactly jarvis", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("capital", ["Jarvis", "jarvis:2026-11-30"]),
      shell("suffixed", ["jarvis-x", "jarvis:2026-11-29"]),
      shell("plain", ["other"]),
      shell("untagged", undefined),
    ]);
    expect(keys.size).toBe(0);
  });

  it("leaves a jarvis thread with a missing or malformed day tag alone", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("no-day", ["jarvis"]),
      shell("short-day", ["jarvis", "jarvis:2026-11-3"]),
      shell("impossible-day", ["jarvis", "jarvis:2026-02-30"]),
    ]);
    expect(keys.size).toBe(0);
  });

  it("never takes a malformed day as the newest", () => {
    const keys = earlierJarvisThreadKeys([
      shell("today", ["jarvis", "jarvis:2026-12-01"]),
      shell("bogus", ["jarvis", "jarvis:2026-99-99"]),
    ]);
    expect(keys.size).toBe(0);
  });

  it("gives each environment its own newest day", () => {
    const keys = earlierJarvisThreadKeys([
      shell("local-today", ["jarvis", "jarvis:2026-12-01"], { pinnedAt: PINNED }),
      shell("local-yesterday", ["jarvis", "jarvis:2026-11-30"]),
      shell("remote-latest", ["jarvis", "jarvis:2026-11-30"], { environmentId: remote }),
      shell("remote-older", ["jarvis", "jarvis:2026-11-28"], { environmentId: remote }),
    ]);
    expect(new Set(keys)).toEqual(
      new Set([key(local, "local-yesterday"), key(remote, "remote-older")]),
    );
  });

  it("lists nothing for no threads", () => {
    expect(earlierJarvisThreadKeys([]).size).toBe(0);
  });
});

describe("jarvisRowDay", () => {
  it("reads the day of a jarvis thread", () => {
    expect(jarvisRowDay({ tags: ["jarvis", "jarvis:2026-11-30"] })).toBe("2026-11-30");
  });

  it.each([
    ["no tags", undefined],
    ["a capitalised tag", ["Jarvis", "jarvis:2026-11-30"]],
    ["no day tag", ["jarvis"]],
    ["an impossible date", ["jarvis", "jarvis:2026-13-01"]],
  ])("is null for %s", (_label, tags) => {
    expect(jarvisRowDay(tags === undefined ? {} : { tags })).toBeNull();
  });
});

describe("formatJarvisDay", () => {
  function inTimeZone(zone: string): Disposable {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    return {
      [Symbol.dispose]: () => {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      },
    };
  }

  it("names the tagged day west of UTC, where its midnight falls the evening before", () => {
    using _zone = inTimeZone("America/Los_Angeles");
    expect(formatJarvisDay("2026-11-30", "en")).toBe("Mon Nov 30");
    expect(formatJarvisDay("2027-01-01", "en")).toBe("Fri Jan 1");
  });

  it("names the tagged day far east of UTC", () => {
    using _zone = inTimeZone("Pacific/Kiritimati");
    expect(formatJarvisDay("2026-11-30", "en")).toBe("Mon Nov 30");
  });

  it("follows the owner's locale", () => {
    expect(formatJarvisDay("2026-11-30", "de")).toBe("Mo. 30. Nov.");
  });

  it("is null for a day that is not on the calendar", () => {
    expect(formatJarvisDay("2026-02-30", "en")).toBeNull();
  });
});

describe("jarvisWaitingCount", () => {
  const threadId = ThreadId.make("today");
  const placement = { type: "time", at: "2026-12-01T08:00:00.000Z" } as const;
  const hash = "abc123";
  function proposal(id: string, state: "proposed" | "succeeded") {
    return {
      id: `jarvis.proposal:${id}`,
      threadId,
      kind: "jarvis.proposal",
      placement,
      updatedAt: "2026-12-01T08:00:00.000Z",
      actions:
        state === "proposed"
          ? [
              { id: `confirm:${hash}`, label: "Confirm", type: "command" },
              { id: `cancel:${hash}`, label: "Cancel", type: "command" },
            ]
          : [],
      data: {
        card: {
          id,
          threadId,
          kind: "retry-pipeline",
          title: "Retry pipeline 4567",
          source: "group/app",
          ask: "Retry failed pipeline 4567.",
          context: null,
          options: [],
          effectText: "Retry the pipeline",
          effectHash: hash,
          state,
          reason: null,
          proposedAt: "2026-12-01T08:00:00.000Z",
          decidedAt: null,
          settledAt: null,
          expiresAt: null,
          outcome: null,
        },
      },
    } as const;
  }
  const otherKindWithActions = {
    id: "gitty.push:1",
    threadId,
    kind: "gitty.push",
    placement,
    updatedAt: "2026-12-01T08:00:00.000Z",
    actions: [{ id: "push", label: "Push", type: "command" }],
    data: {},
  } as const;

  it("is 0 before any snapshot", () => {
    expect(jarvisWaitingCount(null)).toBe(0);
  });

  it("counts only jarvis proposals that still offer actions", () => {
    const cards = {
      threadId,
      cards: [
        proposal("a", "proposed"),
        proposal("b", "succeeded"),
        proposal("c", "proposed"),
        otherKindWithActions,
      ],
    } as unknown as PluginThreadCards;
    expect(jarvisWaitingCount(cards)).toBe(2);
  });

  it("is 0 when every proposal has settled", () => {
    const cards = {
      threadId,
      cards: [proposal("a", "succeeded")],
    } as unknown as PluginThreadCards;
    expect(jarvisWaitingCount(cards)).toBe(0);
  });
});
