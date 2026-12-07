import {
  AgentWorklogEntry,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  WorklogEntryId,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";

const grantedSession: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationOperateScope, AuthAccessWriteScope],
  permissions: [AuthOrchestrationOperateScope, AuthAccessWriteScope],
};

const sessionsAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.success(grantedSession)),
);

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessionsAtom }),
}));
import {
  buildWorklogWindowRange,
  createWorklogEnvironmentAtoms,
  mergeEnvironmentWorklogs,
  shiftWorklogAnchorMs,
} from "./worklog.ts";

const decodeWorklogEntry = Schema.decodeUnknownSync(AgentWorklogEntry);

function makeWorklogEntry(
  overrides: Partial<AgentWorklogEntry> & { readonly id: string },
): AgentWorklogEntry {
  return {
    source: "t3_run",
    environmentId: EnvironmentId.make("env-1"),
    projectId: ProjectId.make("proj-1"),
    projectTitle: TrimmedNonEmptyString.make("T3 Code"),
    threadId: ThreadId.make(`thread-${overrides.id}`),
    runId: RunId.make(`run-${overrides.id}`),
    threadRole: "worker",
    provider: ProviderDriverKind.make("codex"),
    title: TrimmedNonEmptyString.make(`Task ${overrides.id}`),
    status: "completed",
    startedAt: "2026-11-22T01:00:00.000Z",
    endedAt: "2026-11-22T02:00:00.000Z",
    durationMs: NonNegativeInt.make(3_600_000),
    turnCount: PositiveInt.make(2),
    stats: {
      changedFilesCount: NonNegativeInt.make(2),
      commandsCount: NonNegativeInt.make(3),
      inputTokens: NonNegativeInt.make(4000),
      outputTokens: NonNegativeInt.make(1000),
      cachedTokens: NonNegativeInt.make(1500),
      estimatedCostUsd: 0.1,
    },
    ...overrides,
  };
}

describe("client-runtime worklog state", () => {
  it.each(["raw", "merged"] as const)(
    "preserves stored labels while separating queried servers in %s mode",
    (mode) => {
      const response = () => ({
        entries: [
          decodeWorklogEntry(
            makeWorklogEntry({
              id: WorklogEntryId.make("wl-shared"),
              runId: RunId.make("run-shared"),
              environmentId: EnvironmentId.make("env-local"),
            }),
          ),
        ],
        blocks: [],
        dailySummaries: [],
        dayLayouts: {},
      });
      const first = response();
      const second = response();
      const sources = [
        { environmentId: EnvironmentId.make("server-a"), entries: first.entries },
        { environmentId: EnvironmentId.make("server-b"), entries: second.entries },
      ];
      const merged = mergeEnvironmentWorklogs({
        entriesByEnvironment: sources,
        mode,
        timeZone: "UTC",
      });
      expect(
        merged.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
      ).toEqual([
        ["server-a", "env-local"],
        ["server-b", "env-local"],
      ]);
      expect(merged.blocks).toHaveLength(2);
      expect(new Set(merged.blocks.map((block) => block.id)).size).toBe(2);
      expect(merged.stats.totalEntriesCount).toBe(2);
      expect(first.entries[0]?.environmentId).toBe("env-local");
      const filtered = mergeEnvironmentWorklogs({
        entriesByEnvironment: sources,
        mode,
        timeZone: "UTC",
        filter: { environmentIds: [EnvironmentId.make("server-b")] },
      });
      expect(
        filtered.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
      ).toEqual([["server-b", "env-local"]]);
    },
  );

  it.each(["raw", "merged"] as const)(
    "filters by queried connection despite a backfilled label in %s mode",
    (mode) => {
      const row = makeWorklogEntry({
        id: WorklogEntryId.make("shared"),
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("shared-thread"),
      });
      const sources = [
        { environmentId: EnvironmentId.make("env-a"), entries: [row] },
        { environmentId: EnvironmentId.make("env-b"), entries: [row] },
      ];
      for (const selected of ["env-a", "env-b"]) {
        const result = mergeEnvironmentWorklogs({
          entriesByEnvironment: sources,
          mode,
          timeZone: "UTC",
          filter: { environmentIds: [EnvironmentId.make(selected)] },
        });
        expect(
          result.entries.map((entry) => [entry.queriedEnvironmentId, entry.environmentId]),
        ).toEqual([[selected, "env-b"]]);
      }
    },
  );

  it("merges entries across multiple environments, deduplicates overlapping imported CLI runs, and computes daily layout & stats", () => {
    const hubEntry = makeWorklogEntry({
      id: WorklogEntryId.make("wl-hub-1"),
      environmentId: EnvironmentId.make("env-hub"),
      provider: ProviderDriverKind.make("codex"),
      startedAt: "2026-11-22T01:00:00.000Z",
      endedAt: "2026-11-22T02:30:00.000Z",
      durationMs: NonNegativeInt.make(5_400_000),
    });

    const overlappingCli = makeWorklogEntry({
      id: WorklogEntryId.make("wl-hub-cli-dup"),
      source: "imported_cli",
      environmentId: EnvironmentId.make("env-hub"),
      provider: ProviderDriverKind.make("codex"),
      threadId: null,
      runId: null,
      startedAt: "2026-11-22T01:15:00.000Z",
      endedAt: "2026-11-22T02:00:00.000Z",
      durationMs: NonNegativeInt.make(2_700_000),
    });

    const workerPcEntry = makeWorklogEntry({
      id: WorklogEntryId.make("wl-pc-1"),
      environmentId: EnvironmentId.make("env-laptop"),
      provider: ProviderDriverKind.make("claudeAgent"),
      projectId: ProjectId.make("proj-2"),
      projectTitle: TrimmedNonEmptyString.make("Mobile App"),
      startedAt: "2026-11-22T01:30:00.000Z",
      endedAt: "2026-11-22T03:30:00.000Z",
      durationMs: NonNegativeInt.make(7_200_000),
    });

    const merged = mergeEnvironmentWorklogs({
      entriesByEnvironment: [
        { environmentId: hubEntry.environmentId, entries: [hubEntry, overlappingCli] },
        { environmentId: workerPcEntry.environmentId, entries: [workerPcEntry] },
      ],
      mode: "merged",
      gapToleranceMinutes: 5,
      timeZone: "UTC",
    });

    expect(merged.entries.map((e) => e.id)).toEqual(["wl-hub-1", "wl-pc-1"]);
    expect(merged.blocks).toHaveLength(2);
    expect(merged.stats.totalEntriesCount).toBe(2);
    expect(merged.stats.maxConcurrency).toBe(2);
    expect(merged.stats.byProvider).toHaveLength(2);
    expect(merged.dayLayouts["2026-11-22"]).toHaveLength(2);
    expect(merged.dayLayouts["2026-11-22"]?.[0]?.columnCount).toBe(2);
  });

  it("builds deterministic week/day windows and shifts anchor timestamps", () => {
    // 2026-11-22 is a Sunday. With weekStartsOn=1 (Monday), the week is 2026-11-16..2026-11-22
    const anchorMs = Date.parse("2026-11-22T12:00:00.000Z");
    const week = buildWorklogWindowRange({
      anchorMs,
      viewMode: "week",
      timeZone: "Asia/Tokyo",
      weekStartsOn: 1,
    });

    expect(week.days).toHaveLength(7);
    expect(week.days[0]?.dayKey).toBe("2026-11-16");
    expect(week.days[6]?.dayKey).toBe("2026-11-22");
    expect(week.days[6]?.dateLabel).toBe("11/22");

    const dayOnly = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, -1, "day"),
      viewMode: "day",
      timeZone: "Asia/Tokyo",
    });
    expect(dayOnly.days).toHaveLength(1);
    expect(dayOnly.days[0]?.dayKey).toBe("2026-11-21");
  });

  it.each([
    {
      timeZone: "Pacific/Kiritimati",
      anchor: "2023-12-31T12:00:00.000Z",
      firstDay: "2024-01-01",
      lastDay: "2024-01-31",
      since: "2023-12-31T10:00:00.000Z",
      until: "2024-01-31T10:00:00.000Z",
      previous: "2023-12-01",
      nextLastDay: "2024-02-29",
    },
    {
      timeZone: "America/Los_Angeles",
      anchor: "2026-04-01T06:30:00.000Z",
      firstDay: "2026-03-01",
      lastDay: "2026-03-31",
      since: "2026-03-01T08:00:00.000Z",
      until: "2026-04-01T07:00:00.000Z",
      previous: "2026-02-01",
      nextLastDay: "2026-04-30",
    },
  ])("builds and shifts complete local months in $timeZone", (example) => {
    const anchorMs = Date.parse(example.anchor);
    const { timeZone } = example;
    const month = buildWorklogWindowRange({ anchorMs, viewMode: "month", timeZone });

    expect(month.sinceIso).toBe(example.since);
    expect(month.untilIso).toBe(example.until);
    expect(month.days.map((day) => day.dayKey)).toEqual(
      Array.from(
        { length: 31 },
        (_, index) => `${example.firstDay.slice(0, 7)}-${String(index + 1).padStart(2, "0")}`,
      ),
    );
    const last = month.days.at(-1)!;
    const day = buildWorklogWindowRange({
      anchorMs: (last.dayStartMs + last.dayEndMs) / 2,
      viewMode: "day",
      timeZone,
    });
    expect(day.days[0]?.dayKey).toBe(example.lastDay);

    const previous = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, -1, "month", timeZone),
      viewMode: "month",
      timeZone,
    });
    const next = buildWorklogWindowRange({
      anchorMs: shiftWorklogAnchorMs(anchorMs, 1, "month", timeZone),
      viewMode: "month",
      timeZone,
    });
    expect(previous.days[0]?.dayKey).toBe(example.previous);
    expect(previous.untilIso).toBe(month.sinceIso);
    expect(next.sinceIso).toBe(month.untilIso);
    expect(next.days.at(-1)?.dayKey).toBe(example.nextLastDay);
  });

  it.effect(
    "wires query, stats, listIcalFeeds, and commands via createWorklogEnvironmentAtoms",
    () =>
      Effect.gen(function* () {
        const envId = EnvironmentId.make("env-hub");
        const sampleEntry = makeWorklogEntry({ id: WorklogEntryId.make("wl-rpc-1") });
        let feedCount = 0;

        const client = {
          [WS_METHODS.worklogQuery]: () =>
            Effect.succeed({
              entries: [sampleEntry],
              blocks: [],
              dailySummaries: [],
              dayLayouts: {},
            }),
          [WS_METHODS.worklogListIcalFeeds]: () =>
            Effect.succeed({
              feeds: Array.from({ length: feedCount }, (_, index) => ({
                id: `feed-${index + 1}`,
                name: `Feed ${index + 1}`,
                enabled: true,
                timeZone: "UTC",
                gapToleranceMinutes: 5,
                filter: {},
                includeStatsInDescription: true,
                includeThreadUrl: true,
                revokedAt: null,
                createdAt: "2026-11-22T00:00:00.000Z",
                updatedAt: "2026-11-22T00:00:00.000Z",
              })),
            }),
          [WS_METHODS.worklogCreateIcalFeed]: ({ name }: { name: string }) =>
            Effect.sync(() => {
              feedCount += 1;
              return {
                feed: {
                  id: `feed-${feedCount}`,
                  name,
                  enabled: true,
                  timeZone: "UTC",
                  gapToleranceMinutes: 5,
                  filter: {},
                  includeStatsInDescription: true,
                  includeThreadUrl: true,
                  revokedAt: null,
                  createdAt: "2026-11-22T00:00:00.000Z",
                  updatedAt: "2026-11-22T00:00:00.000Z",
                },
                rawToken: "raw-token-123",
              };
            }),
        } as unknown as RpcSession["client"];

        const supervisorState = yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online" as const,
          phase: "connected" as const,
          attempt: 1,
          generation: 1,
        });
        const supervisor = EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId: envId,
            label: "Hub",
            httpBaseUrl: "https://hub.example.test",
            wsBaseUrl: "wss://hub.example.test",
          }),
          state: supervisorState,
          session: yield* SubscriptionRef.make(
            Option.some({
              client,
              scopes: ["orchestration.read", "orchestration.operate"],
            } as unknown as RpcSession),
          ),
        } as unknown as EnvironmentSupervisor["Service"]);

        const streamGeneration = yield* SubscriptionRef.make(0);
        const run: EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
          effect.pipe(
            Effect.provideService(EnvironmentSupervisor, supervisor),
            Effect.provideService(RpcPermissionGuard, {
              authorize: () => Effect.void,
            }),
          );
        const followStream: EnvironmentRegistry["Service"]["followStream"] = (_id, stream) =>
          SubscriptionRef.changes(streamGeneration).pipe(
            Stream.switchMap(() =>
              Stream.provideService(stream, EnvironmentSupervisor, supervisor),
            ),
          );
        const environmentRegistry = EnvironmentRegistry.of({
          run,
          followStream,
          stateChanges: () => SubscriptionRef.changes(supervisorState),
        } as unknown as EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry, environmentRegistry),
            Layer.succeed(EnvironmentSupervisor, supervisor),
          ),
        );
        const worklogAtoms = createWorklogEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() => AtomRegistry.make()),
          (r) => Effect.sync(() => r.dispose()),
        );

        const queryAtom = worklogAtoms.query({
          environmentId: envId,
          input: { timeZone: "UTC" },
        });
        const feedsAtom = worklogAtoms.listIcalFeeds({
          environmentId: envId,
          input: {},
        });

        const unmountQuery = registry.mount(queryAtom);
        const unmountFeeds = registry.mount(feedsAtom);
        try {
          const queryResult = yield* AtomRegistry.getResult(registry, queryAtom, {
            suspendOnWaiting: true,
          });
          expect(queryResult.entries).toHaveLength(1);

          const feedsBefore = yield* AtomRegistry.getResult(registry, feedsAtom, {
            suspendOnWaiting: true,
          });
          expect(feedsBefore.feeds).toHaveLength(0);

          const created = yield* Effect.promise(() =>
            runAtomCommand(registry, worklogAtoms.createIcalFeed, {
              environmentId: envId,
              input: { name: "New Feed", timeZone: "UTC" },
            }),
          );
          expect(created._tag).toBe("Success");

          const feedsAfter = yield* AtomRegistry.getResult(registry, feedsAtom, {
            suspendOnWaiting: true,
          });
          expect(feedsAfter.feeds).toHaveLength(1);
          expect(feedsAfter.feeds[0]?.name).toBe("Feed 1");
        } finally {
          unmountQuery();
          unmountFeeds();
        }
      }).pipe(Effect.scoped),
  );
});
