import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type { StoredConnectionActivity } from "../platform/storageDocument.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { PrimaryConnectionTarget, RelayConnectionTarget } from "./model.ts";
import { selectStaleSandboxConnections } from "./sandboxPruning.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;

const relay = (id: string, label: string, extra: Partial<ConnectionCatalogEntry> = {}) =>
  [
    EnvironmentId.make(id),
    {
      target: new RelayConnectionTarget({ environmentId: EnvironmentId.make(id), label }),
      profile: Option.none(),
      enabled: true,
      ...extra,
    } satisfies ConnectionCatalogEntry,
  ] as const;

const activity = (
  id: string,
  addedDaysAgo: number,
  extra: Partial<StoredConnectionActivity> = {},
) =>
  [
    EnvironmentId.make(id),
    { environmentId: EnvironmentId.make(id), addedAt: NOW - addedDaysAgo * DAY, ...extra },
  ] as const;

const select = (input: {
  readonly entries: ReadonlyArray<ReturnType<typeof relay>>;
  readonly activity?: ReadonlyArray<ReturnType<typeof activity>>;
  readonly retentionDays?: number | null;
  readonly keep?: ReadonlyArray<string>;
  readonly connecting?: ReadonlyArray<string>;
  readonly sandboxIds?: ReadonlyArray<string>;
  readonly gone?: ReadonlyArray<string>;
  readonly withThreads?: ReadonlyArray<string>;
}) =>
  selectStaleSandboxConnections({
    entries: new Map(input.entries),
    activity: new Map(input.activity ?? []),
    retentionDays: input.retentionDays === undefined ? 3 : input.retentionDays,
    now: NOW,
    keep: new Set((input.keep ?? []).map((id) => EnvironmentId.make(id))),
    connecting: new Set((input.connecting ?? []).map((id) => EnvironmentId.make(id))),
    hasLocalThreads: (id: EnvironmentId) => input.withThreads?.includes(id) === true,
    ...(input.sandboxIds === undefined
      ? {}
      : { sandboxIds: new Set(input.sandboxIds.map((id) => EnvironmentId.make(id))) }),
    ...(input.gone === undefined
      ? {}
      : { isGone: (id: EnvironmentId) => input.gone?.includes(id) === true }),
  });

describe("selectStaleSandboxConnections", () => {
  it("removes sandbox connections last used before the cutoff, by the later of added and connected", () => {
    const result = select({
      entries: [
        relay("old", "sbx-old"),
        relay("fresh", "sbx-fresh"),
        relay("reconnected", "sbx-reconnected"),
        relay("edge", "sbx edge"),
      ],
      activity: [
        activity("old", 10),
        activity("fresh", 1),
        activity("reconnected", 30, { lastConnectedAt: NOW - 2 * DAY }),
        activity("edge", 3),
      ],
    });
    expect(result.remove).toEqual(["old"]);
    expect(result.stamp).toEqual([]);
  });

  it("keeps primary, pinned, kept (connected) and non-sandbox connections however old", () => {
    const primaryId = EnvironmentId.make("primary");
    const primary = [
      primaryId,
      {
        target: new PrimaryConnectionTarget({
          environmentId: primaryId,
          label: "sbx-primary",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
        profile: Option.none(),
        enabled: true,
      },
    ] as const;
    const result = select({
      entries: [
        primary,
        relay("pinned", "sbx-pinned", { pinned: true }),
        relay("connected", "sbx-connected"),
        relay("laptop", "My laptop"),
      ],
      activity: [
        activity("primary", 50),
        activity("pinned", 50),
        activity("connected", 50),
        activity("laptop", 50),
      ],
      keep: ["connected"],
    });
    expect(result.remove).toEqual([]);
  });

  it("treats a saved sandbox id as a sandbox whatever its label", () => {
    const result = select({
      entries: [relay("renamed", "Feature work")],
      activity: [activity("renamed", 10)],
      sandboxIds: ["renamed"],
    });
    expect(result.remove).toEqual(["renamed"]);
  });

  it("stamps a sandbox connection with no recorded activity instead of removing it", () => {
    const result = select({ entries: [relay("legacy", "sbx-legacy")] });
    expect(result).toEqual({ remove: [], pause: [], stamp: ["legacy"] });
  });

  it("removes a gone sandbox's connection, even one never connected, unless it holds threads", () => {
    const result = select({
      entries: [
        relay("legacy-gone", "sbx-legacy-gone"),
        relay("new-gone", "sbx-new-gone"),
        relay("history", "sbx-history"),
        relay("old-history", "sbx-old-history"),
      ],
      activity: [activity("new-gone", 0), activity("history", 1), activity("old-history", 10)],
      gone: ["legacy-gone", "new-gone", "history", "old-history"],
      withThreads: ["history", "old-history"],
    });
    expect(result.remove).toEqual(["legacy-gone", "new-gone", "old-history"]);
    // Kept for its threads, it must stop retrying until it ages out.
    expect(result.pause).toEqual(["history"]);
    expect(result.stamp).toEqual([]);
  });

  it("leaves a connecting sandbox alone unless it is gone", () => {
    const result = select({
      entries: [relay("waking", "sbx-waking"), relay("dead", "sbx-dead")],
      activity: [activity("waking", 30), activity("dead", 0)],
      connecting: ["waking", "dead"],
      gone: ["dead"],
    });
    expect(result.remove).toEqual(["dead"]);
  });

  it("removes nothing by age when the setting is off, but still clears out gone sandboxes", () => {
    const result = select({
      entries: [
        relay("old", "sbx-old"),
        relay("legacy", "sbx-legacy"),
        relay("gone", "sbx-gone"),
        relay("gone-history", "sbx-gone-history"),
      ],
      activity: [activity("old", 365), activity("gone-history", 365)],
      retentionDays: null,
      gone: ["gone", "gone-history"],
      withThreads: ["gone-history"],
    });
    expect(result).toEqual({ remove: ["gone"], pause: ["gone-history"], stamp: ["legacy"] });
  });
});
