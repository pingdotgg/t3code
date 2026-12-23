import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellStreamItem,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EnvironmentShells from "../src/state/environmentShells.ts";
import * as ForegroundLoads from "../src/state/foregroundLoads.ts";
import {
  v2Project,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import * as ThreadCommandQueue from "../src/state/threadCommandQueue.ts";
import { recordRpcStream } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Rpc, Shell } = Story;
const { Activity } = Rpc;
const {
  CACHED_SEQUENCE,
  CURRENT_ORIGIN,
  FAMILY_FLAGS,
  FAMILY_ORIGIN,
  HOUR,
  HTTP_SEQUENCE,
  NOW,
  RECENT_ORIGIN,
  SHELL_WIRE_FLAGS,
} = Shell;

const TEST_PR_LINK: ThreadPullRequestLink = {
  host: "github.com",
  repository: "t3tools/t3code",
  number: 42,
  url: "https://github.com/t3tools/t3code/pull/42",
  source: "manual",
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

const STALE_PR_LINK: ThreadPullRequestLink = {
  ...TEST_PR_LINK,
  number: 99,
  url: "https://github.com/t3tools/t3code/pull/99",
};

describe("Spec: Environment Shell Synchronization", () => {
  it.effect(
    "batches live deltas, ignores stale removals, resets on authoritative snapshots, and reuses unchanged rows",
    () => {
      const box = Shell.box("env-shell-batch");
      const fiftyRows: ReadonlyArray<OrchestrationV2ThreadShell> = Array.from(
        { length: 50 },
        (_, index) => ({ ...v2ThreadShell, id: ThreadId.make(`thread-${index}`) }),
      );
      const resetRow: OrchestrationV2ThreadShell = {
        ...v2ThreadShell,
        id: ThreadId.make("reset-row"),
      };
      const renamed: OrchestrationV2ThreadShell = {
        ...v2ThreadShell,
        id: ThreadId.make("renamed-thread"),
      };
      const linked: OrchestrationV2ThreadShell = {
        ...v2ThreadShell,
        id: ThreadId.make("linked-thread"),
        pullRequests: [TEST_PR_LINK],
      };
      const { pullRequests: _omitted, ...unlinked } = linked;

      return Story.make({ name: "shell-batching-resets-and-reuse", hosts: [box] })(
        Shell.open(box),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(1, { threads: fiftyRows }), Shell.synced()),
        Shell.expectLive(box, { sequence: 1 }),

        // 50 live updates coalesce into 16-item WS RPC chunks.
        Shell.watchSequences(box, { untilSequence: 51 }),
        Shell.push(
          box,
          ...Array.from({ length: 50 }, (_, index) =>
            Shell.threadUpdated(2 + index, {
              id: ThreadId.make(`thread-${index}`),
              title: "Updated",
            }),
          ),
        ),
        Shell.expectWatchedSequences(box, [17, 33, 49, 51]),
        Shell.expectLive(box, { sequence: 51 }),

        // Stale removals (<= cursor 51) are ignored; live removals record removedAt without bumping generation.
        Shell.push(box, Shell.threadRemoved(52, "thread-0"), Shell.threadRemoved(51, "thread-1")),
        Shell.expectLive(box, {
          sequence: 52,
          generationUnchanged: true,
          removedAt: [["thread-0", 52]],
        }),

        // An authoritative snapshot rewinds the cursor, bumps generation, and clears removedAt.
        Shell.push(
          box,
          Shell.threadRemoved(52, "thread-0"),
          Shell.snapshot(2, { threads: [resetRow] }),
          Shell.threadRemoved(2, resetRow.id),
          Shell.threadUpdated(3, { ...resetRow, title: "After reset" }),
          Shell.synced(),
          Shell.threadUpdated(4, { ...resetRow, title: "After completion" }),
        ),
        Shell.expectLive(box, {
          sequence: 4,
          generationBumped: true,
          removedAt: [],
          threadTitle: "After completion",
        }),

        // A reconnect snapshot reuses deeply equal rows and never backfills omitted pullRequests.
        Shell.push(box, Shell.snapshot(2, { threads: [v2ThreadShell, renamed, linked] })),
        Shell.expectLive(box, { sequence: 2 }),
        Shell.remember(box, "before-reconnect"),
        Shell.push(
          box,
          Shell.snapshot(3, {
            threads: [
              { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
              { ...renamed, title: "Renamed on reconnect" },
              unlinked,
            ],
          }),
        ),
        Shell.expectLive(box, { sequence: 3 }),
        Shell.expectState(
          box,
          "unchanged row reused, renamed replaced, omitted links preserved",
          (cur, { remembered }) => {
            const before = remembered("before-reconnect");
            const after = Option.getOrThrow(cur.snapshot);
            expect(after.threads[0]).toBe(before.threads[0]);
            expect(after.threads[1]).not.toBe(before.threads[1]);
            expect(after.threads[1]?.title).toBe("Renamed on reconnect");
            expect(after.threads[2]?.pullRequests).toBeUndefined();
          },
        ),
      );
    },
  );

  it.effect(
    "debounces disk persistence, skips unchanged cursor or enrichment writes, and flushes dirty changes on close",
    () => {
      const box = Shell.box("env-shell-persist");
      return Story.make({ name: "shell-dirty-only-persistence", hosts: [box] })(
        Shell.open(box),
        Shell.recordSaves(box),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(1), Shell.synced()),
        Shell.expectLive(box, { sequence: 1 }),
        Story.advance("500 millis"),
        Shell.expectSaves(box, [[1, v2Project.title]]),

        // Cursor-only delta and repository-identity enrichment skip disk writes.
        Shell.push(box, Shell.threadUpdated(10)),
        Shell.expectLive(box, { sequence: 10 }),
        Story.advance("10 seconds"),
        Shell.expectSaves(box, [[1, v2Project.title]]),

        Shell.pushEnrichment(box),
        Story.advance("10 seconds"),
        Shell.expectSaves(box, [[1, v2Project.title]]),
        Shell.expectLive(box, { sequence: 10 }),

        // Authoritative rewind persists; same-sequence content edit flushes on scope close.
        Shell.push(box, Shell.snapshot(4)),
        Shell.expectLive(box, { sequence: 4 }),
        Story.advance("10 seconds"),
        Shell.expectSaves(box, [
          [1, v2Project.title],
          [4, v2Project.title],
        ]),

        Shell.push(
          box,
          Shell.snapshot(4, { projects: [{ ...v2Project, title: "Changed at same sequence" }] }),
        ),
        Shell.expectSnapshot(box, { projectTitle: "Changed at same sequence", await: true }),
        Shell.close(box),
        Shell.expectSaves(box, [
          [1, v2Project.title],
          [4, v2Project.title],
          [4, "Changed at same sequence"],
        ]),
        Shell.expectDiskCache(box, { projectTitle: "Changed at same sequence" }),
      );
    },
  );

  it.effect("publishes only meaningful status transitions across reconnects", () => {
    const box = Shell.box("env-shell-status");
    return Story.make({ name: "shell-status-transitions", hosts: [box] })(
      Shell.open(box),
      Shell.acceptSub(box),
      Shell.push(box, Shell.snapshot(1), Shell.synced()),
      Shell.expectLive(box, { sequence: 1 }),
      Shell.watchStatuses(box, { untilCachedCount: 2 }),

      Shell.holdConfig(box),
      Shell.dropSocket(box, { awaitPhase: "backoff" }),
      Story.advance("500 millis"),
      Story.Client.awaitPhase(box, "connecting", (s) => s.stage === "synchronizing"),
      Shell.dropSocket(box, { awaitPhase: "backoff" }),
      Shell.expectWatchedStatuses(box, ["live", "cached", "synchronizing", "cached"]),
      Shell.releaseConfig(box),
    );
  });

  it.effect("keeps shell stream alive across platform bearer credential rotation", () => {
    const box = Shell.box("env-cred-rotate", {
      acceptedBearerTokens: ["token-v1", "token-v2"],
    });
    return Story.make({ name: "shell-credential-rotation", hosts: [box] })(
      Shell.open(box, { transport: "platform-bearer", bearerToken: "token-v1", http: "snapshot" }),
      Shell.acceptSub(box),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: HTTP_SEQUENCE }),

      Shell.rotateCredential(box, "token-v2"),
      Shell.push(box, Shell.threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread")),
      Shell.expectLive(box, { sequence: HTTP_SEQUENCE + 1 }),
      Shell.expectCounts(box, { http: 1, subs: 1 }),
    );
  });

  it.effect(
    "opts into shell omissions, distinguishes enrichment from authoritative resets, resumes on reconnect, and renews after a migration",
    () => {
      const box = Shell.box("env-shell-family", {
        serverConfig: { shellThreadFamilies: true, shellOlderSettled: true },
      });

      return Story.make({ name: "shell-omissions-and-migration-reload", hosts: [box] })(
        Shell.open(box, {
          databaseMigration: 70,
          http: { kind: "custom", snapshot: { ...v2ShellSnapshot, snapshotSequence: 1 } },
        }),
        Shell.acceptSub(box, { match: { afterSequence: 1, ...FAMILY_FLAGS } }),
        Shell.expectSnapshot(box, { generationPositive: true, removedAt: [], await: true }),
        Shell.expectHttpQueries(box, [{ ...FAMILY_FLAGS, resumeFrom: undefined }]),
        Shell.remember(box, "initial"),

        // Enrichment does not bump generation; live removal records removedAt.
        Shell.push(
          box,
          {
            kind: "snapshot",
            snapshot: { ...v2ShellSnapshot, snapshotSequence: 1, threads: [] },
            resolvedRepositoryIdentityRoots: [],
          },
          Shell.threadRemoved(2, "thread-gone"),
        ),
        Shell.expectSnapshot(box, {
          generationUnchanged: true,
          removedAt: [["thread-gone", 2]],
          await: true,
        }),

        // Authoritative snapshot bumps generation and clears removedAt.
        Shell.push(box, Shell.snapshot(5)),
        Shell.expectSnapshot(box, { sequence: 5, removedAt: [], await: true }),

        // Normal reconnect resumes from seq 5 with zero extra HTTP loads.
        Shell.reconnect(box, { minGeneration: 2 }),
        Shell.acceptSub(box, { match: { afterSequence: 5, ...FAMILY_FLAGS } }),
        Shell.expectCounts(box, { http: 1 }),

        // A migrated server resumes too, and the rows it rewrote arrive with the renewal.
        Shell.reconnect(box, { minGeneration: 3, databaseMigration: 71 }),
        Shell.acceptSub(box, { match: { afterSequence: 5, httpSnapshotFallback: true } }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: 5 }),
        Shell.expectCounts(box, { http: 1 }),
        Story.settle(),
        Story.advance("10 seconds"),
        Shell.acceptSub(box, { match: { afterSequence: 5 } }),
        Shell.expectCounts(box, { http: 2 }),
      );
    },
  );

  it.effect(
    "continues a saved list of any age, build or migration, but not one that lacks rows the server expects",
    () => {
      const box = Shell.box("env-cold-origin");
      const cases = [
        {
          origin: (now: number) => ({ ...CURRENT_ORIGIN, snapshotAt: now - HOUR }),
          resumes: true,
        },
        { origin: () => undefined, resumes: false },
        {
          origin: (now: number) => ({
            ...CURRENT_ORIGIN,
            databaseMigration: 70,
            serverVersion: "0.9.0",
            snapshotAt: now - HOUR,
          }),
          resumes: true,
        },
        {
          origin: (now: number) => ({ ...CURRENT_ORIGIN, snapshotAt: now - 30 * 24 * HOUR }),
          resumes: true,
        },
        {
          origin: (now: number) => ({
            ...CURRENT_ORIGIN,
            omitIdleSubagents: true,
            snapshotAt: now - HOUR,
          }),
          resumes: false,
        },
      ] as const;

      return Story.make({ name: "shell-cold-start-cache-origin-validation", hosts: [box] })(
        Shell.setClock(NOW),
        Shell.open(box, { http: "snapshot" }),
        Shell.close(box),
        ...cases.flatMap(({ origin, resumes }, index) => {
          const expectedSeq = resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE;
          const expectedHttpTotal = cases.slice(0, index + 1).filter((c) => !c.resumes).length;
          return [
            Shell.startFreshScope(box, { sequence: CACHED_SEQUENCE, origin }),
            Shell.acceptSub(box, {
              match: resumes
                ? { afterSequence: expectedSeq, httpSnapshotFallback: true }
                : { afterSequence: expectedSeq },
              without: resumes ? [] : ["httpSnapshotFallback"],
            }),
            Shell.push(box, Shell.synced()),
            Shell.expectLive(box, { sequence: expectedSeq }),
            Story.advance("500 millis"),
            Shell.expectCounts(box, { http: expectedHttpTotal }),
            !resumes &&
              Shell.expectDiskCache(box, { sequence: HTTP_SEQUENCE, origin: CURRENT_ORIGIN }),
          ];
        }),
      );
    },
  );

  it.effect("preloads early HTTP on prepared relay routes before initialConfig settles", () => {
    const relay = Shell.familyBox("env-early-nocache");
    return Story.make({
      name: "shell-early-http-preload",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [relay],
      seedStorage: (storage) => Shell.seedCache(storage, relay, CACHED_SEQUENCE),
    })(
      Shell.setClock(NOW),
      Shell.open(relay, { transport: "relay", holdConfig: true, http: "snapshot" }),
      Shell.expectSnapshot(relay, {
        sequence: HTTP_SEQUENCE,
        notStatus: "live",
        generationPositive: true,
        await: true,
      }),
      Shell.expectHttpQueries(relay, [{ ...FAMILY_FLAGS, resumeFrom: undefined }]),
      Shell.acceptSub(relay, {
        match: {
          afterSequence: HTTP_SEQUENCE,
          knownProjectIdentities: "identities-1",
          ...FAMILY_FLAGS,
        },
        without: ["httpSnapshotFallback"],
      }),
      Shell.releaseConfig(relay, { awaitPhase: "connected" }),
      Shell.push(relay, Shell.synced()),
      Shell.expectLive(relay, { sequence: HTTP_SEQUENCE }),
    );
  });

  const shellRow = (id: string, overrides?: Partial<OrchestrationV2ThreadShell>) => {
    const threadId = ThreadId.make(id);
    return {
      ...v2ThreadShell,
      id: threadId,
      title: id,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: threadId },
      ...overrides,
    };
  };
  const heldRows = [
    shellRow("first"),
    shellRow("drifted"),
    shellRow("changing"),
    shellRow("older", { settledOverride: "settled", settledAt: v2ThreadShell.createdAt }),
    shellRow("gone"),
    shellRow("removed"),
    shellRow("last"),
  ];
  const heldCut = { before: "2026-06-18T00:00:00.000Z", counts: [], asOfSequence: 1 };
  const titles = (snapshot: Option.Option<OrchestrationV2ShellSnapshot>) =>
    Option.getOrThrow(snapshot).threads.map((row) => row.title);
  const EXPIRED_ORIGIN = { ...FAMILY_ORIGIN, serverVersion: "0.9.0", snapshotAt: NOW - 13 * HOUR };
  const seedHeldRows =
    (box: ReturnType<typeof Shell.familyBox>) =>
    (storage: Parameters<typeof Shell.seedCache>[0]) => {
      Shell.seedCache(storage, box, CACHED_SEQUENCE, EXPIRED_ORIGIN);
      storage.shellCache.set(box.environmentId, {
        ...storage.shellCache.get(box.environmentId)!,
        threads: heldRows,
        olderSettled: heldCut,
      });
    };

  it.effect(
    "shows an expired list as current, then repairs it in place beside live changes",
    () => {
      const box = Shell.familyBox("env-renewal");
      const cut = { before: "2026-06-19T00:00:00.000Z", counts: [], asOfSequence: 12 };
      return Story.make({
        name: "shell-renewal",
        hosts: [box],
        seedStorage: seedHeldRows(box),
      })(
        Shell.setClock(NOW),
        Shell.open(box, {
          http: {
            kind: "custom",
            gate: true,
            snapshot: {
              ...v2ShellSnapshot,
              snapshotSequence: 12,
              olderSettled: cut,
              // Another order, a repaired row, a row the client missed, and no "older" or "gone".
              threads: [
                shellRow("missed"),
                shellRow("last"),
                shellRow("removed"),
                shellRow("changing", { title: "changing, as loaded" }),
                shellRow("drifted", { title: "repaired" }),
                shellRow("first"),
              ],
            },
          },
        }),
        Shell.acceptSub(box, {
          match: { afterSequence: CACHED_SEQUENCE },
          // This socket would load the list anyway, so a refusal must not cost another round trip.
          without: ["httpSnapshotFallback"],
        }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),
        Shell.expectCounts(box, { http: 0 }),
        Story.settle(),
        Story.advance("10 seconds"),
        Shell.awaitHttpStarted(box),
        Shell.push(
          box,
          {
            kind: "thread.updated",
            sequence: 13,
            location: "active",
            thread: shellRow("changing", { title: "changed meanwhile" }),
          },
          Shell.threadRemoved(14, "removed"),
        ),
        Shell.expectLive(box, { sequence: 14 }),
        Shell.releaseHttp(box),
        // The server patches rows it sent on a subscription, so a new one starts from whole rows.
        Shell.acceptSub(box, { match: { afterSequence: 14 } }),
        Shell.expectState(box, "stays live with every row in place", (current) => {
          expect(current.status).toBe("live");
          expect(titles(current.snapshot)).toEqual([
            "first",
            "repaired",
            "changed meanwhile",
            "older",
            "last",
            "missed",
          ]);
        }),
        // A new generation would drop the rows that expanded subagents and older pages loaded.
        Shell.expectSnapshot(box, { generationUnchanged: true }),
        Shell.push(box, Shell.synced(15)),
        Shell.expectLive(box, { sequence: 15 }),
        Story.advance("1 second"),
        Shell.expectDiskCache(box, {
          origin: { ...FAMILY_ORIGIN, snapshotAt: NOW + 10_000 },
        }),
        Shell.expectState(box, "saves what a fresh client would hold", (_, { storage }) => {
          const saved = storage.shellCache.get(box.environmentId)!;
          expect(saved.threads.map((row) => row.title)).toEqual([
            "first",
            "repaired",
            "changed meanwhile",
            "last",
            "missed",
          ]);
          expect(saved.olderSettled).toEqual(cut);
        }),
        Story.advance("7 hours"),
        Shell.expectCounts(box, { http: 1 }),
        Story.advance("61 minutes"),
        Shell.awaitHttpStarted(box),
        Shell.expectCounts(box, { http: 2 }),
      );
    },
  );

  it.effect("renews over the socket when HTTP keeps failing, without showing a sync", () => {
    const box = Shell.familyBox("env-renewal-no-http");
    return Story.make({
      name: "shell-renewal-no-http",
      hosts: [box],
      seedStorage: seedHeldRows(box),
    })(
      Shell.setClock(NOW),
      Shell.open(box, { http: { kind: "custom", status: 503 } }),
      Shell.acceptSub(box, { match: { afterSequence: CACHED_SEQUENCE } }),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),
      Story.settle(),
      Story.advance("10 seconds"),
      Story.settle(),
      Shell.expectCounts(box, { http: 1, subs: 1 }),
      Story.advance("130 seconds"),
      Shell.acceptSub(box, { match: FAMILY_FLAGS, without: ["afterSequence"] }),
      Shell.expectCounts(box, { http: 2 }),
      Shell.expectSnapshot(box, { status: "live", sequence: CACHED_SEQUENCE }),
      Shell.push(
        box,
        {
          kind: "snapshot",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: CACHED_SEQUENCE + 1,
            threads: [shellRow("drifted", { title: "repaired" }), shellRow("first")],
          },
        },
        Shell.synced(),
      ),
      // The delete between the held cursor and the snapshot arrives as an event.
      Shell.acceptSub(box, { match: { afterSequence: CACHED_SEQUENCE } }),
      Shell.expectState(box, "repairs the rows in place", (current) => {
        expect(current.status).toBe("live");
        expect(titles(current.snapshot)).toEqual(["first", "repaired", "older"]);
        // The older pages on screen are read by this cut and by the generation.
        expect(Option.getOrThrow(current.snapshot).olderSettled).toEqual(heldCut);
      }),
      Shell.expectSnapshot(box, { generationUnchanged: true }),
      Shell.push(box, Shell.threadRemoved(CACHED_SEQUENCE + 1, "older"), Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE + 1 }),
      Shell.expectState(box, "drops the deleted row", (current) => {
        expect(titles(current.snapshot)).toEqual(["first", "repaired"]);
      }),
      Story.advance("1 second"),
      Shell.expectDiskCache(box, {
        origin: { ...FAMILY_ORIGIN, snapshotAt: NOW + 140_000 },
      }),
      Shell.reconnect(box, { minGeneration: 2 }),
      Shell.acceptSub(box, { match: { afterSequence: CACHED_SEQUENCE + 1 } }),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE + 1 }),
      Story.advance("1 hour"),
      Shell.expectCounts(box, { http: 2 }),
    );
  });

  it.effect("renews only while nothing loads, and lets an opened thread stop it", () => {
    const box = Shell.familyBox("env-renewal-calm");
    // It connects again and again, and has no list to load meanwhile.
    const machineOff = Shell.familyBox("env-renewal-machine-off");
    const threadLoads = (loading: boolean) =>
      Story.do(`a thread ${loading ? "starts" : "stops"} loading`, (state) =>
        Context.get(state.runtimeContext(), ForegroundLoads.ForegroundLoads).report(
          "thread",
          "opened",
          loading,
        ),
      );
    return Story.make({
      name: "shell-renewal-calm",
      hosts: [box, machineOff],
      seedStorage: seedHeldRows(box),
    })(
      Shell.setClock(NOW),
      Shell.open(machineOff),
      Story.Host.setSilent(machineOff, true),
      Story.Host.dropSockets(machineOff),
      threadLoads(true),
      Shell.open(box, { http: { kind: "custom", gate: true } }),
      Shell.acceptSub(box),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),
      Story.advance("1 minute"),
      Shell.expectCounts(box, { http: 0 }),
      threadLoads(false),
      Story.settle(),
      Story.advance("5 seconds"),
      Story.Client.retryNow(machineOff),
      Story.Client.awaitPhase(machineOff, "connecting"),
      Story.settle(),
      Story.advance("5 seconds"),
      Shell.awaitHttpStarted(box),
      threadLoads(true),
      Story.settle(),
      Shell.expectCounts(box, { http: 1, httpCompleted: 0, minAbortedHttp: 1 }),
      threadLoads(false),
      Story.settle(),
      Story.advance("1 minute"),
      Shell.expectCounts(box, { http: 1 }),
      Shell.expectDiskCache(box, { sequence: CACHED_SEQUENCE, origin: EXPIRED_ORIGIN }),
      Story.advance("70 seconds"),
      Shell.expectCounts(box, { http: 2 }),
      // Every try that does not finish doubles the wait for the next one.
      threadLoads(true),
      Story.settle(),
      threadLoads(false),
      Story.settle(),
      Story.advance("200 seconds"),
      Shell.expectCounts(box, { http: 2 }),
      Story.advance("50 seconds"),
      Shell.expectCounts(box, { http: 3 }),
    );
  });

  it.effect("renews only while the app is open, and starts over when it closed halfway", () => {
    const box = Shell.familyBox("env-renewal-closed-app");
    return Story.make({
      name: "shell-renewal-closed-app",
      hosts: [box],
      seedStorage: seedHeldRows(box),
    })(
      Shell.setClock(NOW),
      Shell.open(box, { http: { kind: "custom", gate: true } }),
      Shell.acceptSub(box),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),
      Story.settle(),
      Story.advance("8 seconds"),
      Activity.setAppState("background"),
      Story.settle(),
      Story.advance("1 hour"),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),
      Shell.expectCounts(box, { http: 0 }),
      Activity.setAppState("active"),
      Story.settle(),
      Story.advance("9 seconds"),
      Shell.expectCounts(box, { http: 0 }),
      Story.advance("1 second"),
      Shell.awaitHttpStarted(box),
      Activity.setAppState("background"),
      Story.settle(),
      Shell.expectCounts(box, { http: 1, httpCompleted: 0, minAbortedHttp: 1 }),
      Story.advance("1 hour"),
      Shell.expectCounts(box, { http: 1 }),
      Activity.setAppState("active"),
      Story.settle(),
      Story.advance("10 seconds"),
      Shell.awaitHttpStarted(box),
      Shell.expectCounts(box, { http: 2 }),
    );
  });

  it.effect(
    "reloads with live flags when initialConfig disables descriptor-advertised omissions",
    () => {
      const relay = Shell.familyBox("env-early-mismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      return Story.make({
        name: "shell-early-http-omission-mismatch",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relay],
      })(
        Shell.setClock(NOW),
        Shell.open(relay, { transport: "relay", holdConfig: true, http: "incrementing" }),
        Shell.acceptSub(relay, {
          match: {
            afterSequence: HTTP_SEQUENCE,
            knownProjectIdentities: "identities-1",
            ...FAMILY_FLAGS,
          },
        }),
        Shell.releaseConfig(relay, { awaitPhase: "connected" }),
        Shell.acceptSub(relay, {
          match: { afterSequence: HTTP_SEQUENCE + 1, knownProjectIdentities: "identities-2" },
          without: ["omitIdleSubagents", "omitOlderSettled"],
        }),
        Shell.push(relay, Shell.synced()),
        Shell.expectLive(relay, { sequence: HTTP_SEQUENCE + 1 }),
        Story.advance("500 millis"),
        Shell.expectHttpQueries(relay, [
          { ...FAMILY_FLAGS, resumeFrom: undefined },
          { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
        ]),
        Shell.expectDiskCache(relay, {
          sequence: HTTP_SEQUENCE + 1,
          origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
        }),
      );
    },
  );

  it.effect("guards socket-confirmed rows from late deferred HTTP PR link fills", () => {
    const relay = Shell.familyBox("env-pr-race");
    return Story.make({
      name: "shell-pr-fill-race",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [relay],
    })(
      Shell.setClock(NOW),
      Shell.open(relay, {
        transport: "relay",
        http: {
          kind: "custom",
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: HTTP_SEQUENCE,
            threads: [{ ...v2ThreadShell, pullRequests: [STALE_PR_LINK] }],
          },
        },
      }),
      Shell.acceptSub(relay, { match: { afterSequence: HTTP_SEQUENCE } }),
      Shell.push(
        relay,
        Shell.snapshot(HTTP_SEQUENCE + 1, { threads: [{ ...v2ThreadShell, pullRequests: [] }] }),
        Shell.synced(),
      ),
      Shell.expectLive(relay, { sequence: HTTP_SEQUENCE + 1 }),
      Story.advance("1 millis"),
      Story.advance("500 millis"),
      Shell.expectSnapshot(relay, { threadPullRequests: [] }),
      Shell.expectDiskCache(relay, { threadPullRequests: [] }),
    );
  });

  it.effect(
    "resumes immediately over WS while early HTTP is pending and ignores the late response",
    () => {
      const relay = Shell.familyBox("env-pending-http");
      return Story.make({
        name: "shell-resumable-ws-beats-pending-http",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relay],
        seedStorage: (storage) => Shell.seedCache(storage, relay, CACHED_SEQUENCE, FAMILY_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(relay, { transport: "relay", http: { kind: "custom", gate: true } }),
        Shell.acceptSub(relay, {
          match: { afterSequence: CACHED_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(relay, Shell.threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread"), Shell.synced()),
        Shell.expectLive(relay, { sequence: HTTP_SEQUENCE + 1 }),
        Shell.releaseHttp(relay),
        Story.advance("1 millis"),
        Shell.expectCounts(relay, { httpCompleted: 0 }),
        Shell.expectSnapshot(relay, { sequence: HTTP_SEQUENCE + 1 }),
      );
    },
  );

  it.effect(
    "aborts stalled early HTTP after 30ms grace on empty cache and falls back to WS snapshot",
    () => {
      const relay = Shell.familyBox("env-stalled-empty");
      return Story.make({
        name: "shell-stalled-http-30ms-grace",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relay],
      })(
        Shell.setClock(NOW),
        Shell.open(relay, { transport: "relay", http: { kind: "custom", gate: true } }),
        Shell.awaitHttpStarted(relay),
        Story.advance("30 millis"),
        Shell.acceptSub(relay, {
          exact: { ...FAMILY_FLAGS, ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(relay, Shell.snapshot(HTTP_SEQUENCE + 1), Shell.synced()),
        Shell.expectLive(relay, { sequence: HTTP_SEQUENCE + 1 }),
        Shell.releaseHttp(relay),
        Story.advance("1 millis"),
        Shell.expectCounts(relay, { minAbortedHttp: 1 }),
      );
    },
  );

  it.effect("recovers from stream defects on reconnect and after 250ms automatic backoff", () => {
    const box = Shell.box("env-shell-defect");
    return Story.make({
      name: "shell-stream-defect-recovery",
      hosts: [box],
      seedStorage: (storage) => Shell.seedCache(storage, box, CACHED_SEQUENCE, RECENT_ORIGIN),
    })(
      Shell.setClock(NOW),
      Shell.open(box),
      Shell.acceptSub(box),
      Shell.push(
        box,
        Shell.threadUpdated(CACHED_SEQUENCE + 1, { status: "completed" }),
        Shell.synced(),
      ),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE + 1 }),

      Shell.die(box, "shell invariant failed"),
      Shell.expectError(box, { message: "Could not synchronize environment data." }),
      Shell.reconnect(box, { minGeneration: 2 }),
      Shell.acceptSub(box, { match: { afterSequence: CACHED_SEQUENCE + 1 } }),
      Shell.push(
        box,
        Shell.threadUpdated(CACHED_SEQUENCE + 2, { status: "running" }),
        Shell.synced(),
      ),
      Shell.expectLive(box, {
        sequence: CACHED_SEQUENCE + 2,
        threadStatus: "running",
        noError: true,
      }),

      Shell.die(box, "second shell defect"),
      Shell.expectError(box),
      Story.advance("250 millis"),
      Shell.acceptSub(box, { match: { afterSequence: CACHED_SEQUENCE + 2 } }),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: CACHED_SEQUENCE + 2 }),
    );
  });

  it.effect(
    "trips 30s completion watchdog on hung streams, drops late markers, and guards post-refusal retries",
    () => {
      const box = Shell.box("env-shell-watchdog");
      return Story.make({
        name: "shell-completion-watchdog",
        hosts: [box],
        seedStorage: (storage) => Shell.seedCache(storage, box, 10_000, RECENT_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(box),
        Shell.acceptSub(box, { as: "hung", match: { afterSequence: 10_000 } }),
        Story.advance("30 seconds"),
        Shell.expectCached(box, { hasError: true }),

        Shell.pushOn(box, "hung", Shell.synced(10_900)),
        Story.advance("100 millis"),
        Shell.expectCached(box, { sequence: 10_000 }),

        Story.advance("150 millis"),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(10_400), Shell.synced()),
        Shell.expectLive(box, { sequence: 10_400, noError: true }),

        Shell.reconnect(box, { minGeneration: 2 }),
        Shell.acceptSub(box, { match: { afterSequence: 10_400, httpSnapshotFallback: true } }),
        Shell.push(box, Shell.snapshotRequired),
        Shell.acceptSub(box, { without: ["afterSequence"] }),
        Story.advance("30 seconds"),
        Shell.expectCached(box, { hasError: true }),
      );
    },
  );

  it.effect(
    "retries premature clean EOF after 250ms and reloads after snapshotless synchronized",
    () => {
      const box = Shell.box("env-shell-eof");
      return Story.make({ name: "shell-premature-eof-and-empty-sync", hosts: [box] })(
        Shell.open(box, {
          onSub: (sub, index) => {
            if (index === 0) sub.endClean();
            else if (index === 1) sub.send(Shell.synced());
            else sub.send(Shell.snapshot(21), Shell.synced());
          },
        }),
        Shell.acceptSub(box),
        Story.advance("250 millis"),
        Shell.acceptSub(box),
        Shell.acceptSub(box),
        Shell.expectLive(box, { sequence: 21 }),
      );
    },
  );

  it.effect(
    "falls back to HTTP on cold and warm snapshot-required while ignoring same-batch synchronized",
    () => {
      const box = Shell.box("env-shell-fallback");
      return Story.make({
        name: "shell-snapshot-required-http-fallback",
        hosts: [box],
        seedStorage: (storage) => Shell.seedCache(storage, box, CACHED_SEQUENCE, RECENT_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(box, { http: "incrementing" }),
        Shell.acceptSub(box, {
          match: { afterSequence: CACHED_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(box, Shell.snapshotRequired),
        Shell.acceptSub(box, {
          match: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
          without: ["httpSnapshotFallback"],
        }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: HTTP_SEQUENCE }),

        Shell.setHttp(box, {
          kind: "custom",
          gate: true,
          snapshot: { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + 1 },
          projectIdentities: "identities-2",
        }),
        Shell.reconnect(box, { minGeneration: 2 }),
        Shell.acceptSub(box, {
          match: { afterSequence: HTTP_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(box, Shell.snapshotRequired, Shell.synced(10_900)),
        Shell.awaitHttpStarted(box),
        Shell.expectSnapshot(box, { status: "synchronizing", sequence: HTTP_SEQUENCE }),
        Shell.releaseHttp(box),
        Shell.acceptSub(box, {
          match: { afterSequence: HTTP_SEQUENCE + 1, knownProjectIdentities: "identities-2" },
          without: ["httpSnapshotFallback"],
        }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: HTTP_SEQUENCE + 1 }),
      );
    },
  );

  it.effect(
    "buffers opening-session items until initialConfig and discards them on environmentId mismatch",
    () => {
      const box = Shell.familyBox("env-open-wrong");
      return Story.make({ name: "shell-opening-wrong-env-discarded", hosts: [box] })(
        Shell.open(box, { wrongEnvId: "environment-other" }),
        Shell.acceptSub(box, {
          exact: { ...FAMILY_FLAGS, ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(box, Shell.snapshot(99), Shell.synced()),
        Story.advance("1 millis"),
        Shell.expectNoSnapshot(box),
        Shell.releaseConfig(box, { awaitPhase: "blocked" }),
        Story.advance("500 millis"),
        Shell.expectNoSnapshot(box, { notCached: true }),
      );
    },
  );

  it.effect(
    "reloads with live flags on pre- and post-registration opening-session omission mismatches",
    () => {
      const preMismatchRelay = Shell.familyBox("env-open-premismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const lateMismatchBox = Shell.familyBox("env-open-latemismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });

      return Story.make({
        name: "shell-opening-omission-mismatches",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [preMismatchRelay, lateMismatchBox],
      })(
        Shell.open(preMismatchRelay, {
          transport: "relay",
          holdConfig: true,
          http: { kind: "custom", gate: true, status: 503 },
        }),
        Shell.awaitHttpStarted(preMismatchRelay),
        Shell.releaseConfig(preMismatchRelay, { awaitPhase: "connected" }),
        Shell.releaseHttp(preMismatchRelay),
        Shell.acceptSub(preMismatchRelay, {
          exact: { ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(preMismatchRelay, Shell.snapshot(42), Shell.synced()),
        Shell.expectLive(preMismatchRelay, { sequence: 42 }),

        Shell.open(lateMismatchBox, { holdConfig: true }),
        Shell.acceptSub(lateMismatchBox, {
          exact: { ...FAMILY_FLAGS, ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(lateMismatchBox, Shell.snapshot(55), Shell.synced()),
        Story.advance("1 millis"),
        Shell.releaseConfig(lateMismatchBox, { awaitPhase: "connected" }),
        Shell.acceptSub(lateMismatchBox, {
          exact: { ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(lateMismatchBox, Shell.snapshot(56), Shell.synced()),
        Shell.expectLive(lateMismatchBox, { sequence: 56 }),
      );
    },
  );

  it.effect(
    "never blocks replacement or demotes live when a buffered opening session is cancelled",
    () => {
      const box = Shell.familyBox("env-open-cancelled");
      return Story.make({ name: "shell-opening-cancelled-no-demote", hosts: [box] })(
        Shell.open(box, { holdConfig: true }),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(77), Shell.synced()),
        Story.advance("1 millis"),
        Shell.holdConfig(box),
        Shell.dropSocket(box, { awaitPhase: "backoff" }),
        Story.advance("3 seconds"),
        Shell.acceptSub(box),
        Shell.push(box, Shell.snapshot(78), Shell.synced()),
        Shell.watchTimeline(box),
        Shell.releaseConfig(box, { awaitPhase: "connected" }),
        Shell.expectLive(box, { sequence: 78 }),
        Story.advance("1 millis"),
        Shell.expectTimeline(box, "never demotes once live at 78", (entries) => {
          const at78 = entries.filter((e) => e.sequence === 78);
          expect(at78.length).toBeGreaterThanOrEqual(1);
          expect(at78.every((e) => e.status === "live")).toBe(true);
        }),
      );
    },
  );

  it.effect("preserves a promoted relay stream across prepared descriptor object refreshes", () => {
    const relay = Shell.familyBox("env-open-promoted-relay");
    return Story.make({
      name: "shell-promoted-relay-descriptor-refresh",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [relay],
    })(
      Shell.open(relay, { transport: "relay" }),
      Shell.acceptSub(relay),
      Shell.refreshPreparedDescriptor(relay),
      Story.advance("1 millis"),
      Shell.push(relay, Shell.snapshot(33), Shell.synced()),
      Shell.expectLive(relay, { sequence: 33 }),
      Shell.expectCounts(relay, { subs: 1 }),
    );
  });

  it.effect(
    "advances throughSequence without reallocating or saving, refuses regression, and respects authoritative snapshots",
    () => {
      const relay = Shell.familyBox("env-through-happy");
      return Story.make({
        name: "shell-through-sequence-happy-path",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relay],
        seedStorage: (storage) => Shell.seedCache(storage, relay, 10_000, FAMILY_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(relay, { transport: "relay", http: "resumable" }),
        Shell.acceptSub(relay, {
          match: {
            afterSequence: 10_000,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
        }),
        Shell.remember(relay, "initial"),

        // Enrichment neither advances cursor nor marks live.
        Shell.pushEnrichment(relay, 10_900),
        Story.advance("1 millis"),
        Shell.expectSnapshot(relay, { status: "synchronizing", sequence: 10_000 }),

        // Cursor-only synchronized advances sequence without reallocating arrays or writing disk.
        Shell.push(relay, Shell.synced(10_900)),
        Shell.expectLive(relay, { sequence: 10_900 }),
        Story.advance("10 seconds"),
        Shell.expectState(
          relay,
          "preserves array references and skips disk write",
          (cur, { remembered, lastSaveCount, storage }) => {
            const before = remembered("initial");
            const after = Option.getOrThrow(cur.snapshot);
            expect(after.projects).toBe(before.projects);
            expect(after.threads).toBe(before.threads);
            expect(after.archivedThreads).toBe(before.archivedThreads);
            expect(storage.counters.shellSaves).toBe(lastSaveCount);
          },
        ),

        // Bundled replay delta + synchronized advances through both.
        Shell.reconnect(relay, { minGeneration: 2 }),
        Shell.acceptSub(relay, {
          match: { afterSequence: 10_900, httpSnapshotFallback: true },
        }),
        Shell.push(
          relay,
          Shell.threadUpdated(10_950, { title: "Updated during replay" }),
          Shell.synced(11_001),
        ),
        Shell.expectLive(relay, { sequence: 11_001, threadTitle: "Updated during replay" }),
        Shell.remember(relay, "bundled"),

        // Lower throughSequence never regresses cursor or replaces snapshot reference.
        Shell.reconnect(relay, { minGeneration: 3 }),
        Shell.acceptSub(relay, { match: { afterSequence: 11_001 } }),
        Shell.push(relay, Shell.synced(10_500)),
        Shell.expectLive(relay, { sequence: 11_001 }),
        Shell.expectState(
          relay,
          "lower throughSequence preserves exact snapshot",
          (cur, { remembered }) => {
            expect(Option.getOrThrow(cur.snapshot)).toBe(remembered("bundled"));
          },
        ),

        // Authoritative snapshot takes precedence over trailing synchronized (cross-chunk & same-chunk).
        Shell.reconnect(relay, { minGeneration: 4 }),
        Shell.acceptSub(relay),
        Shell.push(
          relay,
          Shell.snapshot(11_500, { threads: [{ ...v2ThreadShell, title: "Midstream" }] }),
        ),
        Shell.expectSnapshot(relay, { sequence: 11_500, await: true }),
        Shell.push(relay, Shell.synced(11_900)),
        Shell.expectLive(relay, { sequence: 11_500, threadTitle: "Midstream" }),
        Shell.push(relay, Shell.threadUpdated(11_501, { title: "Live after midstream" })),
        Shell.expectLive(relay, { sequence: 11_501, threadTitle: "Live after midstream" }),

        Shell.reconnect(relay, { minGeneration: 5 }),
        Shell.acceptSub(relay),
        Shell.push(
          relay,
          Shell.snapshot(11_700, {
            threads: [{ ...v2ThreadShell, title: "Authoritative rewind" }],
          }),
          Shell.synced(11_900),
        ),
        Shell.expectLive(relay, { sequence: 11_700, threadTitle: "Authoritative rewind" }),
      );
    },
  );

  it.effect("stops partial replay at the last applied delta on mid-stream defect", () => {
    const box = Shell.box("env-through-partial");
    return Story.make({
      name: "shell-through-sequence-partial-defect",
      hosts: [box],
      seedStorage: (storage) => Shell.seedCache(storage, box, 10_000, RECENT_ORIGIN),
    })(
      Shell.setClock(NOW),
      Shell.open(box),
      Shell.acceptSub(box),
      Shell.push(box, Shell.threadUpdated(10_100, { title: "Partial" })),
      Shell.expectSnapshot(box, { sequence: 10_100, await: true }),
      Shell.die(box, "replay failed mid-stream"),
      Shell.expectError(box),
      Story.advance("250 millis"),
      Shell.acceptSub(box, { match: { afterSequence: 10_100, httpSnapshotFallback: true } }),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: 10_100 }),
    );
  });

  it.effect(
    "drops stale buffered throughSequence when application-active wakeup replaces an opening attempt",
    () => {
      const box = Shell.familyBox("env-through-wakeup");
      return Story.make({
        name: "shell-through-sequence-wakeup-drop",
        hosts: [box],
        seedStorage: (storage) => Shell.seedCache(storage, box, 10_000, FAMILY_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(box, { holdConfig: true }),
        Shell.acceptSub(box, { as: "old" }),
        Shell.push(box, Shell.synced(12_900)),
        Story.advance("1 millis"),
        Shell.watchTimeline(box, { untilLiveSequence: 10_200 }),
        Story.Network.wakeup("application-active"),
        Shell.acceptSub(box, {
          match: { afterSequence: 10_000 },
          sameSocketAs: "old",
          differentRequestFrom: "old",
        }),
        Shell.releaseConfig(box, { awaitPhase: "connected" }),
        Shell.push(box, Shell.synced(10_200)),
        Shell.expectTimeline(box, "never observed stale 12_900", (entries) => {
          expect(entries.some((e) => e.sequence === 12_900)).toBe(false);
        }),
      );
    },
  );

  it.effect("never commits buffered opening completion after a mid-handshake disconnect", () => {
    const box = Shell.familyBox("env-through-disconnect");
    return Story.make({
      name: "shell-through-sequence-disconnect-drop",
      hosts: [box],
      seedStorage: (storage) => Shell.seedCache(storage, box, 10_000, FAMILY_ORIGIN),
    })(
      Shell.setClock(NOW),
      Shell.open(box, { holdConfig: true }),
      Shell.acceptSub(box),
      Shell.push(box, Shell.synced(10_900)),
      Story.advance("1 millis"),
      Shell.watchTimeline(box, { untilLiveSequence: 10_300 }),
      Shell.dropSocket(box, { awaitPhase: "cached" }),
      Shell.releaseConfig(box),
      Story.advance("1 millis"),
      Shell.expectSnapshot(box, { sequence: 10_000 }),
      Story.advance("3 seconds"),
      Story.Client.awaitConnected(box),
      Shell.acceptSub(box, { match: { afterSequence: 10_000 } }),
      Shell.push(box, Shell.synced(10_300)),
      Shell.expectTimeline(box, "never observed 10_900 or premature live", (entries) => {
        expect(entries.some((e) => e.sequence === 10_900)).toBe(false);
        expect(entries.slice(0, -1).some((e) => e.status === "live")).toBe(false);
      }),
    );
  });

  it.effect(
    "ignores stale absent thread patches and reloads HTTP on a live missing active patch",
    () => {
      const box = Shell.box("env-missing-patch-live");
      return Story.make({
        name: "shell-missing-patch-live-reload",
        hosts: [box],
        seedStorage: (storage) => Shell.seedCache(storage, box, CACHED_SEQUENCE, RECENT_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(box, { http: "snapshot" }),
        Shell.acceptSub(box),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: CACHED_SEQUENCE }),

        Shell.push(
          box,
          Shell.threadPatched(CACHED_SEQUENCE, "thread-missing", { title: "Stale ghost" }),
          Shell.threadPatched(CACHED_SEQUENCE + 1, v2ThreadShell.id, { title: "Patched title" }),
        ),
        Shell.expectLive(box, { sequence: CACHED_SEQUENCE + 1, threadTitle: "Patched title" }),
        Shell.expectCounts(box, { http: 0, subs: 1 }),

        Shell.push(
          box,
          Shell.threadPatched(CACHED_SEQUENCE + 2, "thread-missing", { title: "Missing target" }),
          Shell.cursor(CACHED_SEQUENCE + 3),
        ),
        Shell.acceptSub(box, {
          exact: {
            afterSequence: HTTP_SEQUENCE,
            knownProjectIdentities: "identities-1",
            ...SHELL_WIRE_FLAGS,
            requestCompletionMarker: true,
          },
        }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: HTTP_SEQUENCE, generationBumped: true }),
      );
    },
  );

  it.effect(
    "invalidates the whole replay chunk when a missing thread patch precedes synchronized",
    () => {
      const relay = Shell.familyBox("env-missing-patch-chunk");
      return Story.make({
        name: "shell-missing-patch-same-chunk",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relay],
        seedStorage: (storage) => Shell.seedCache(storage, relay, 10_000, FAMILY_ORIGIN),
      })(
        Shell.setClock(NOW),
        Shell.open(relay, {
          transport: "relay",
          http: {
            kind: "custom",
            gate: true,
            resumableOnResumeFrom: true,
            snapshot: { ...v2ShellSnapshot, snapshotSequence: 12_000 },
            projectIdentities: "identities-reload",
          },
        }),
        Shell.acceptSub(relay, {
          match: { afterSequence: 10_000, httpSnapshotFallback: true, ...SHELL_WIRE_FLAGS },
        }),
        Shell.push(
          relay,
          Shell.threadUpdated(10_050, { title: "Should not commit before missing patch" }),
          Shell.threadPatched(10_100, "thread-missing-in-replay", {
            title: "Missing during replay",
          }),
          Shell.synced(10_900),
        ),
        Shell.awaitHttpStarted(relay),
        Shell.push(relay, Shell.synced(11_500)),
        Story.advance("1 millis"),
        Shell.expectSnapshot(relay, {
          status: "synchronizing",
          sequence: 10_000,
          threadTitle: v2ThreadShell.title,
        }),
        Shell.releaseHttp(relay),
        Shell.acceptSub(relay, {
          exact: {
            afterSequence: 12_000,
            knownProjectIdentities: "identities-reload",
            ...FAMILY_FLAGS,
            ...SHELL_WIRE_FLAGS,
            requestCompletionMarker: true,
          },
        }),
        Shell.push(relay, Shell.synced()),
        Shell.expectLive(relay, { sequence: 12_000 }),
      );
    },
  );

  it.effect(
    "overlays optimistic updates on EnvironmentShells, forgets pending at the receipt sequence, and clears shell state on environment removal",
    () => {
      const box = Shell.box("env-shell-queue-and-removal");
      const encodeShellItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellStreamItem));

      return Story.make({ name: "shell-queue-and-removal", hosts: [box] })(
        Story.Client.registerBearer(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.do(
          "exercise ThreadCommandQueue.snapshots/pending and explicit environment removal",
          (state) =>
            Effect.gen(function* () {
              const stream = yield* recordRpcStream(
                state.host(box),
                ORCHESTRATION_V2_WS_METHODS.subscribeShell,
                { encode: encodeShellItem },
              );
              const shells = Context.get(
                state.runtimeContext(),
                EnvironmentShells.EnvironmentShells,
              );
              const queue = Context.get(
                state.runtimeContext(),
                ThreadCommandQueue.ThreadCommandQueue,
              );

              // Subscribe to EnvironmentShells to drive the real host shell stream and observe removal.
              let sawPopulated = false;
              const clearedAfterRemoval = yield* Deferred.make<void>();
              const watchShell = yield* shells.changes(box.environmentId).pipe(
                Stream.runForEach((current) => {
                  if (Option.isSome(current.snapshot)) {
                    sawPopulated = true;
                    return Effect.void;
                  }
                  return sawPopulated
                    ? Deferred.succeed(clearedAfterRemoval, undefined)
                    : Effect.void;
                }),
                Effect.forkScoped,
              );
              const sub = yield* stream.take();
              sub.send(
                { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 1 } },
                { kind: "synchronized" },
              );

              const awaitTitle = (expected: string) =>
                queue.snapshots(box.environmentId).pipe(
                  Stream.filter((value) =>
                    Option.exists(value, (current) => current.threads[0]?.title === expected),
                  ),
                  Stream.runHead,
                );
              yield* awaitTitle(v2ThreadShell.title);

              const reply = yield* Deferred.make<{ readonly sequence: number }>();
              const command = yield* queue
                .optimistic(
                  { environmentId: box.environmentId, threadId: v2ThreadShell.id },
                  (row) => ({ ...row, title: "Renamed" }),
                  Deferred.await(reply),
                )
                .pipe(Effect.forkChild);

              yield* awaitTitle("Renamed");
              yield* Deferred.succeed(reply, { sequence: 2 });
              yield* Fiber.join(command);
              yield* awaitTitle("Renamed");

              sub.send({
                kind: "snapshot",
                snapshot: { ...v2ShellSnapshot, snapshotSequence: 2 },
              });
              yield* queue.pending(box.environmentId).pipe(
                Stream.filter((pending) => pending.length === 0),
                Stream.runHead,
              );
              // The shell at the receipt sequence is authoritative, even when it disagrees.
              yield* awaitTitle(v2ThreadShell.title);

              // Explicit environment removal resets the active shell reader back to empty.
              yield* state.registry().remove(box.environmentId);
              yield* Deferred.await(clearedAfterRemoval);
              yield* Fiber.interrupt(watchShell);
            }),
        ),
      );
    },
  );
});
