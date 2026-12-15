import {
  ThreadId,
  type OrchestrationV2ThreadShell,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  v2Project,
  v2ShellSnapshot,
  v2ThreadShell,
} from "../src/state/orchestrationV2TestFixtures.ts";
import * as Story from "../testkit/story/Story.ts";

const { Shell } = Story;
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
        Shell.expectState(
          box,
          "same-sequence title edit applied",
          (cur) => {
            expect(Option.getOrThrow(cur.snapshot).projects[0]?.title).toBe(
              "Changed at same sequence",
            );
          },
          {
            awaitPredicate: (s) =>
              Option.exists(
                s.snapshot,
                (snap) => snap.projects[0]?.title === "Changed at same sequence",
              ),
          },
        ),
        Shell.close(box),
        Shell.expectSaves(box, [
          [1, v2Project.title],
          [4, v2Project.title],
          [4, "Changed at same sequence"],
        ]),
        Shell.expectState(box, "disk cache holds final title", (_cur, { storage }) => {
          expect(storage.shellCache.get(box.environmentId)?.projects[0]?.title).toBe(
            "Changed at same sequence",
          );
        }),
      );
    },
  );

  it.effect(
    "publishes only meaningful status transitions across reconnects and keeps streams alive across credential rotation",
    () => {
      const statusBox = Shell.box("env-shell-status");
      const rotateBox = Shell.box("env-cred-rotate", {
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });

      return Story.make({
        name: "shell-status-transitions-and-credential-rotation",
        hosts: [statusBox, rotateBox],
      })(
        // 1. Suppresses noisy preparing/opening stages: only live -> cached -> synchronizing -> cached.
        Shell.open(statusBox),
        Shell.acceptSub(statusBox),
        Shell.push(statusBox, Shell.snapshot(1), Shell.synced()),
        Shell.expectLive(statusBox, { sequence: 1 }),
        Shell.watchStatuses(statusBox, { untilCachedCount: 2 }),

        Shell.holdConfig(statusBox),
        Shell.dropSocket(statusBox, { awaitPhase: "backoff" }),
        Story.advance("500 millis"),
        Story.Client.awaitPhase(statusBox, "connecting", (s) => s.stage === "synchronizing"),
        Shell.dropSocket(statusBox, { awaitPhase: "backoff" }),
        Shell.expectWatchedStatuses(statusBox, ["live", "cached", "synchronizing", "cached"]),
        Shell.releaseConfig(statusBox),

        // 2. Rotating the platform bearer token updates prepared in-place without reloading or dropping WS.
        Shell.open(rotateBox, {
          transport: "platform-bearer",
          bearerToken: "token-v1",
          http: "snapshot",
        }),
        Shell.acceptSub(rotateBox),
        Shell.push(rotateBox, Shell.synced()),
        Shell.expectLive(rotateBox, { sequence: HTTP_SEQUENCE }),

        Shell.rotateCredential(rotateBox, "token-v2"),
        Shell.push(rotateBox, Shell.threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread")),
        Shell.expectLive(rotateBox, { sequence: HTTP_SEQUENCE + 1 }),
        Shell.expectState(rotateBox, "single HTTP load and single WS subscription", (_cur, ctx) => {
          expect(ctx.httpQueries).toHaveLength(1);
          expect(ctx.subCount).toBe(1);
        }),
      );
    },
  );

  it.effect(
    "opts into shell omissions, distinguishes enrichment from authoritative resets, resumes on reconnect, and reloads on migration bump",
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
        Shell.expectState(
          box,
          "initial HTTP load opts into omission flags",
          (cur, { httpQueries }) => {
            expect(httpQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);
            expect(cur.generation).toBeGreaterThan(0);
            expect(cur.removedAt.size).toBe(0);
          },
          { awaitPredicate: (s) => s.generation > 0 },
        ),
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
        Shell.expectState(
          box,
          "enrichment keeps generation stable while tracking removedAt",
          (cur, { lastGeneration }) => {
            expect(cur.generation).toBe(lastGeneration);
            expect(cur.removedAt.get(ThreadId.make("thread-gone"))).toBe(2);
          },
          { awaitPredicate: (s) => s.removedAt.size > 0 },
        ),

        // Authoritative snapshot bumps generation and clears removedAt.
        Shell.push(box, Shell.snapshot(5)),
        Shell.expectState(
          box,
          "authoritative reset clears removedAt",
          (cur) => {
            expect(cur.removedAt.size).toBe(0);
          },
          {
            awaitPredicate: (s) => Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 5),
          },
        ),

        // Normal reconnect resumes from seq 5 with zero extra HTTP loads.
        Shell.reconnect(box, { minGeneration: 2 }),
        Shell.acceptSub(box, { match: { afterSequence: 5, ...FAMILY_FLAGS } }),
        Shell.expectState(box, "normal reconnect skips HTTP", (_cur, { httpQueries }) => {
          expect(httpQueries).toHaveLength(1);
        }),

        // Bumping databaseMigration forces a full HTTP reload on reconnect.
        Shell.reconnect(box, { minGeneration: 3, databaseMigration: 71 }),
        Shell.acceptSub(box),
        Shell.expectState(
          box,
          "migration bump triggers second HTTP load",
          (_cur, { httpQueries }) => {
            expect(httpQueries).toHaveLength(2);
          },
        ),
      );
    },
  );

  it.effect(
    "validates cold-start cache origins across fresh, missing, migration, version, and 12h-expired entries",
    () => {
      const box = Shell.box("env-cold-origin");
      const cases = [
        {
          label: "recent matching origin resumes",
          origin: (now: number) => ({ ...CURRENT_ORIGIN, snapshotAt: now - HOUR }),
          resumes: true,
        },
        { label: "missing origin reloads", origin: () => undefined, resumes: false },
        {
          label: "migration mismatch reloads",
          origin: (now: number) => ({
            ...CURRENT_ORIGIN,
            databaseMigration: 70,
            snapshotAt: now - HOUR,
          }),
          resumes: false,
        },
        {
          label: "server version mismatch reloads",
          origin: (now: number) => ({
            ...CURRENT_ORIGIN,
            serverVersion: "0.9.0",
            snapshotAt: now - HOUR,
          }),
          resumes: false,
        },
        {
          label: "12h expired origin reloads",
          origin: (now: number) => ({ ...CURRENT_ORIGIN, snapshotAt: now - 12 * HOUR }),
          resumes: false,
        },
      ] as const;

      return Story.make({ name: "shell-cold-start-cache-origin-validation", hosts: [box] })(
        Shell.setClock(NOW),
        Shell.open(box, { http: "snapshot" }),
        Shell.close(box),
        ...cases.flatMap(({ label, origin, resumes }, index) => {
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
            Shell.expectState(box, label, (_cur, { httpQueries, storage }) => {
              expect(httpQueries).toHaveLength(expectedHttpTotal);
              if (!resumes) {
                expect(storage.shellCache.get(box.environmentId)).toMatchObject({
                  snapshotSequence: HTTP_SEQUENCE,
                  origin: { ...CURRENT_ORIGIN },
                });
              }
            }),
          ];
        }),
      );
    },
  );

  it.effect(
    "preloads early HTTP on prepared relay routes and reloads on 12h mid-handshake expiry or omission mismatch",
    () => {
      const noCacheRelay = Shell.familyBox("env-early-nocache");
      const expiringRelay = Shell.familyBox("env-early-expiring");
      const mismatchRelay = Shell.familyBox("env-early-mismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });

      return Story.make({
        name: "shell-early-http-preload-and-expiry",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [noCacheRelay, expiringRelay, mismatchRelay],
        seedStorage: (storage) => {
          Shell.seedCache(storage, noCacheRelay, CACHED_SEQUENCE);
          Shell.seedCache(storage, expiringRelay, CACHED_SEQUENCE, {
            ...FAMILY_ORIGIN,
            snapshotAt: NOW - 12 * HOUR + 1,
          });
        },
      })(
        Shell.setClock(NOW),

        // 1. No resumable origin: early HTTP renders non-live rows before initialConfig settles.
        Shell.open(noCacheRelay, { transport: "relay", holdConfig: true, http: "snapshot" }),
        Shell.expectState(
          noCacheRelay,
          "early HTTP snapshot rendered before live",
          (cur, { httpQueries }) => {
            expect(cur.status).not.toBe("live");
            expect(cur.generation).toBeGreaterThan(0);
            expect(httpQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);
          },
          {
            awaitPredicate: (s) =>
              Option.exists(s.snapshot, (snap) => snap.snapshotSequence === HTTP_SEQUENCE),
          },
        ),
        Shell.acceptSub(noCacheRelay, {
          match: {
            afterSequence: HTTP_SEQUENCE,
            knownProjectIdentities: "identities-1",
            ...FAMILY_FLAGS,
          },
          without: ["httpSnapshotFallback"],
        }),
        Shell.releaseConfig(noCacheRelay, { awaitPhase: "connected" }),
        Shell.push(noCacheRelay, Shell.synced()),
        Shell.expectLive(noCacheRelay, { sequence: HTTP_SEQUENCE }),

        // 2. Cache valid at handshake start expires by 1ms mid-handshake -> forces full HTTP reload.
        Shell.open(expiringRelay, {
          transport: "relay",
          holdWsTicket: true,
          http: { kind: "custom", resumableOnResumeFrom: true },
        }),
        Shell.awaitTicketStarted(expiringRelay),
        Story.advance("1 millis"),
        Shell.releaseTicket(expiringRelay),
        Shell.acceptSub(expiringRelay, {
          match: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
          without: ["httpSnapshotFallback"],
        }),
        Shell.expectState(expiringRelay, "reloaded without resumeFrom", (_cur, { httpQueries }) => {
          expect(httpQueries).toEqual([{ ...FAMILY_FLAGS, resumeFrom: undefined }]);
        }),
        Shell.push(expiringRelay, Shell.synced()),
        Shell.expectLive(expiringRelay, { sequence: HTTP_SEQUENCE }),

        // 3. Descriptor advertises omissions but live initialConfig disables them -> reloads with live flags.
        Shell.open(mismatchRelay, { transport: "relay", holdConfig: true, http: "incrementing" }),
        Shell.acceptSub(mismatchRelay, {
          match: {
            afterSequence: HTTP_SEQUENCE,
            knownProjectIdentities: "identities-1",
            ...FAMILY_FLAGS,
          },
        }),
        Shell.releaseConfig(mismatchRelay, { awaitPhase: "connected" }),
        Shell.acceptSub(mismatchRelay, {
          match: { afterSequence: HTTP_SEQUENCE + 1, knownProjectIdentities: "identities-2" },
          without: ["omitIdleSubagents", "omitOlderSettled"],
        }),
        Shell.push(mismatchRelay, Shell.synced()),
        Shell.expectLive(mismatchRelay, { sequence: HTTP_SEQUENCE + 1 }),
        Story.advance("500 millis"),
        Shell.expectState(
          mismatchRelay,
          "persists corrected origin",
          (_cur, { httpQueries, storage }) => {
            expect(httpQueries).toEqual([
              { ...FAMILY_FLAGS, resumeFrom: undefined },
              { omitIdleSubagents: false, omitOlderSettled: false, resumeFrom: undefined },
            ]);
            expect(storage.shellCache.get(mismatchRelay.environmentId)).toMatchObject({
              snapshotSequence: HTTP_SEQUENCE + 1,
              origin: { ...CURRENT_ORIGIN, snapshotAt: NOW + 1 },
            });
          },
        ),
      );
    },
  );

  it.effect(
    "guards socket-confirmed rows from late deferred PR fills and bounds stalled early HTTP to 30ms",
    () => {
      const prRaceRelay = Shell.familyBox("env-pr-race");
      const pendingHttpRelay = Shell.familyBox("env-pending-http");
      const stalledEmptyRelay = Shell.familyBox("env-stalled-empty");

      return Story.make({
        name: "shell-pr-fill-race-and-stalled-http-grace",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [prRaceRelay, pendingHttpRelay, stalledEmptyRelay],
        seedStorage: (storage) => {
          Shell.seedCache(storage, pendingHttpRelay, CACHED_SEQUENCE, FAMILY_ORIGIN);
        },
      })(
        Shell.setClock(NOW),

        // 1. Late 1ms deferred HTTP PR link decode never overwrites socket-confirmed pullRequests: [].
        Shell.open(prRaceRelay, {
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
        Shell.acceptSub(prRaceRelay, { match: { afterSequence: HTTP_SEQUENCE } }),
        Shell.push(
          prRaceRelay,
          Shell.snapshot(HTTP_SEQUENCE + 1, { threads: [{ ...v2ThreadShell, pullRequests: [] }] }),
          Shell.synced(),
        ),
        Shell.expectLive(prRaceRelay, { sequence: HTTP_SEQUENCE + 1 }),
        Story.advance("1 millis"),
        Story.advance("500 millis"),
        Shell.expectState(
          prRaceRelay,
          "socket empty pullRequests preserved",
          (cur, { storage }) => {
            expect(Option.getOrThrow(cur.snapshot).threads[0]?.pullRequests).toEqual([]);
            expect(
              storage.shellCache.get(prRaceRelay.environmentId)?.threads[0]?.pullRequests,
            ).toEqual([]);
          },
        ),

        // 2. Resumable cache resumes immediately over WS while early HTTP is pending, ignoring late HTTP.
        Shell.open(pendingHttpRelay, {
          transport: "relay",
          http: { kind: "custom", gate: true },
        }),
        Shell.acceptSub(pendingHttpRelay, {
          match: { afterSequence: CACHED_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(
          pendingHttpRelay,
          Shell.threadRemoved(HTTP_SEQUENCE + 1, "no-such-thread"),
          Shell.synced(),
        ),
        Shell.expectLive(pendingHttpRelay, { sequence: HTTP_SEQUENCE + 1 }),
        Shell.releaseHttp(pendingHttpRelay),
        Story.advance("1 millis"),
        Shell.expectState(pendingHttpRelay, "late HTTP answer discarded", (cur, ctx) => {
          expect(ctx.httpCompletedCount).toBe(0);
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(HTTP_SEQUENCE + 1);
        }),

        // 3. Empty cache waits 30ms grace on stalled HTTP, then aborts it and takes a full WS snapshot.
        Shell.open(stalledEmptyRelay, {
          transport: "relay",
          http: { kind: "custom", gate: true },
        }),
        Shell.awaitHttpStarted(stalledEmptyRelay),
        Story.advance("30 millis"),
        Shell.acceptSub(stalledEmptyRelay, {
          exact: { ...FAMILY_FLAGS, ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(stalledEmptyRelay, Shell.snapshot(HTTP_SEQUENCE + 1), Shell.synced()),
        Shell.expectLive(stalledEmptyRelay, { sequence: HTTP_SEQUENCE + 1 }),
        Shell.releaseHttp(stalledEmptyRelay),
        Story.advance("1 millis"),
        Shell.expectState(stalledEmptyRelay, "stalled HTTP was aborted", (_cur, ctx) => {
          expect(ctx.abortedHttpCount).toBeGreaterThanOrEqual(1);
        }),
      );
    },
  );

  it.effect(
    "recovers from stream defects, 30s completion watchdog timeouts, premature EOF, and snapshot-required fallbacks",
    () => {
      const defectBox = Shell.box("env-shell-defect");
      const watchdogBox = Shell.box("env-shell-watchdog");
      const eofBox = Shell.box("env-shell-eof");
      const fallbackBox = Shell.box("env-shell-fallback");

      return Story.make({
        name: "shell-defect-watchdog-eof-and-fallback",
        hosts: [defectBox, watchdogBox, eofBox, fallbackBox],
        seedStorage: (storage) => {
          Shell.seedCache(storage, defectBox, CACHED_SEQUENCE, RECENT_ORIGIN);
          Shell.seedCache(storage, watchdogBox, 10_000, RECENT_ORIGIN);
          Shell.seedCache(storage, fallbackBox, CACHED_SEQUENCE, RECENT_ORIGIN);
        },
      })(
        Shell.setClock(NOW),

        // 1. Stream defect surfaces error, recovers on reconnect and automatically after 250ms backoff.
        Shell.open(defectBox),
        Shell.acceptSub(defectBox),
        Shell.push(
          defectBox,
          Shell.threadUpdated(CACHED_SEQUENCE + 1, { status: "completed" }),
          Shell.synced(),
        ),
        Shell.expectLive(defectBox, { sequence: CACHED_SEQUENCE + 1 }),
        Shell.die(defectBox, "shell invariant failed"),
        Shell.expectState(
          defectBox,
          "defect sets error message",
          (cur) => {
            expect(cur.error).toEqual(Option.some("Could not synchronize environment data."));
          },
          { awaitPredicate: (s) => Option.isSome(s.error) },
        ),
        Shell.reconnect(defectBox, { minGeneration: 2 }),
        Shell.acceptSub(defectBox, { match: { afterSequence: CACHED_SEQUENCE + 1 } }),
        Shell.push(
          defectBox,
          Shell.threadUpdated(CACHED_SEQUENCE + 2, { status: "running" }),
          Shell.synced(),
        ),
        Shell.expectLive(defectBox, {
          sequence: CACHED_SEQUENCE + 2,
          threadStatus: "running",
          noError: true,
        }),
        Shell.die(defectBox, "second shell defect"),
        Shell.expectState(defectBox, "second defect recorded", () => {}, {
          awaitPredicate: (s) => Option.isSome(s.error),
        }),
        Story.advance("250 millis"),
        Shell.acceptSub(defectBox, { match: { afterSequence: CACHED_SEQUENCE + 2 } }),
        Shell.push(defectBox, Shell.synced()),
        Shell.expectLive(defectBox, { sequence: CACHED_SEQUENCE + 2 }),

        // 2. Hung subscribeShell trips 30s watchdog, drops late markers, retries at 250ms, and keeps post-refusal watchdog.
        Shell.open(watchdogBox),
        Shell.acceptSub(watchdogBox, { as: "hung", match: { afterSequence: 10_000 } }),
        Story.advance("30 seconds"),
        Shell.expectState(watchdogBox, "30s watchdog flips to cached with error", (cur) => {
          expect(cur.status).toBe("cached");
          expect(Option.isSome(cur.error)).toBe(true);
        }),
        Shell.pushOn(watchdogBox, "hung", Shell.synced(10_900)),
        Story.advance("100 millis"),
        Shell.expectState(watchdogBox, "late marker dropped during backoff", (cur) => {
          expect(cur.status).toBe("cached");
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(10_000);
        }),
        Story.advance("150 millis"),
        Shell.acceptSub(watchdogBox),
        Shell.push(watchdogBox, Shell.snapshot(10_400), Shell.synced()),
        Shell.expectLive(watchdogBox, { sequence: 10_400, noError: true }),
        Shell.reconnect(watchdogBox, { minGeneration: 2 }),
        Shell.acceptSub(watchdogBox, {
          match: { afterSequence: 10_400, httpSnapshotFallback: true },
        }),
        Shell.push(watchdogBox, Shell.snapshotRequired),
        Shell.acceptSub(watchdogBox, { without: ["afterSequence"] }),
        Story.advance("30 seconds"),
        Shell.expectState(
          watchdogBox,
          "post-refusal replacement still guarded by 30s watchdog",
          (cur) => {
            expect(cur.status).toBe("cached");
            expect(Option.isSome(cur.error)).toBe(true);
          },
        ),

        // 3. Premature clean EOF retries at 250ms; synchronized without snapshot immediately reloads.
        Shell.open(eofBox, {
          onSub: (sub, index) => {
            if (index === 0) sub.endClean();
            else if (index === 1) sub.send(Shell.synced());
            else sub.send(Shell.snapshot(21), Shell.synced());
          },
        }),
        Shell.acceptSub(eofBox),
        Story.advance("250 millis"),
        Shell.acceptSub(eofBox),
        Shell.acceptSub(eofBox),
        Shell.expectLive(eofBox, { sequence: 21 }),

        // 4. Cold & warm snapshot-required fall back to HTTP without httpSnapshotFallback, ignoring same-batch synchronized.
        Shell.open(fallbackBox, { http: "incrementing" }),
        Shell.acceptSub(fallbackBox, {
          match: { afterSequence: CACHED_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(fallbackBox, Shell.snapshotRequired),
        Shell.acceptSub(fallbackBox, {
          match: { afterSequence: HTTP_SEQUENCE, knownProjectIdentities: "identities-1" },
          without: ["httpSnapshotFallback"],
        }),
        Shell.push(fallbackBox, Shell.synced()),
        Shell.expectLive(fallbackBox, { sequence: HTTP_SEQUENCE }),

        Shell.setHttp(fallbackBox, {
          kind: "custom",
          gate: true,
          snapshot: { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE + 1 },
          projectIdentities: "identities-2",
        }),
        Shell.reconnect(fallbackBox, { minGeneration: 2 }),
        Shell.acceptSub(fallbackBox, {
          match: { afterSequence: HTTP_SEQUENCE, httpSnapshotFallback: true },
        }),
        Shell.push(fallbackBox, Shell.snapshotRequired, Shell.synced(10_900)),
        Shell.awaitHttpStarted(fallbackBox),
        Shell.expectState(fallbackBox, "same-batch synchronized did not advance cursor", (cur) => {
          expect(cur.status).toBe("synchronizing");
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(HTTP_SEQUENCE);
        }),
        Shell.releaseHttp(fallbackBox),
        Shell.acceptSub(fallbackBox, {
          match: { afterSequence: HTTP_SEQUENCE + 1, knownProjectIdentities: "identities-2" },
          without: ["httpSnapshotFallback"],
        }),
        Shell.push(fallbackBox, Shell.synced()),
        Shell.expectLive(fallbackBox, { sequence: HTTP_SEQUENCE + 1 }),
      );
    },
  );

  it.effect(
    "buffers opening-session shell items until initialConfig validates environmentId and flags, and preserves promoted relay streams",
    () => {
      const wrongEnvBox = Shell.familyBox("env-open-wrong");
      const preMismatchRelay = Shell.familyBox("env-open-premismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const lateMismatchBox = Shell.familyBox("env-open-latemismatch", {
        shellThreadFamilies: false,
        shellOlderSettled: false,
      });
      const cancelledBox = Shell.familyBox("env-open-cancelled");
      const promotedRelay = Shell.familyBox("env-open-promoted-relay");

      return Story.make({
        name: "shell-opening-session-validation-and-promotion",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [wrongEnvBox, preMismatchRelay, lateMismatchBox, cancelledBox, promotedRelay],
      })(
        // 1. Wrong environmentId discards buffered opening items and never caches.
        Shell.open(wrongEnvBox, { wrongEnvId: "environment-other" }),
        Shell.acceptSub(wrongEnvBox, {
          exact: { ...FAMILY_FLAGS, ...SHELL_WIRE_FLAGS, requestCompletionMarker: true },
        }),
        Shell.push(wrongEnvBox, Shell.snapshot(99), Shell.synced()),
        Story.advance("1 millis"),
        Shell.expectState(wrongEnvBox, "buffered while unvalidated", (cur) => {
          expect(cur.snapshot).toEqual(Option.none());
        }),
        Shell.releaseConfig(wrongEnvBox, { awaitPhase: "blocked" }),
        Story.advance("500 millis"),
        Shell.expectState(
          wrongEnvBox,
          "discarded on environmentId mismatch",
          (cur, { storage }) => {
            expect(cur.snapshot).toEqual(Option.none());
            expect(storage.shellCache.has(wrongEnvBox.environmentId)).toBe(false);
          },
        ),

        // 2. Pre-registration and post-registration omission mismatches reload with live flags.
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

        // 3. Cancelled opening session never blocks replacement, and promotion never demotes live.
        Shell.open(cancelledBox, { holdConfig: true }),
        Shell.acceptSub(cancelledBox),
        Shell.push(cancelledBox, Shell.snapshot(77), Shell.synced()),
        Story.advance("1 millis"),
        Shell.holdConfig(cancelledBox),
        Shell.dropSocket(cancelledBox, { awaitPhase: "backoff" }),
        Story.advance("3 seconds"),
        Shell.acceptSub(cancelledBox),
        Shell.push(cancelledBox, Shell.snapshot(78), Shell.synced()),
        Shell.watchTimeline(cancelledBox),
        Shell.releaseConfig(cancelledBox, { awaitPhase: "connected" }),
        Shell.expectLive(cancelledBox, { sequence: 78 }),
        Story.advance("1 millis"),
        Shell.expectTimeline(cancelledBox, "never demotes once live at 78", (entries) => {
          const at78 = entries.filter((e) => e.sequence === 78);
          expect(at78.length).toBeGreaterThanOrEqual(1);
          expect(at78.every((e) => e.status === "live")).toBe(true);
        }),

        // 4. Promoted relay session survives prepared descriptor object refresh without dropping WS.
        Shell.open(promotedRelay, { transport: "relay" }),
        Shell.acceptSub(promotedRelay),
        Shell.refreshPreparedDescriptor(promotedRelay),
        Story.advance("1 millis"),
        Shell.push(promotedRelay, Shell.snapshot(33), Shell.synced()),
        Shell.expectLive(promotedRelay, { sequence: 33 }),
        Shell.expectState(promotedRelay, "still single subscription", (_cur, { subCount }) => {
          expect(subCount).toBe(1);
        }),
      );
    },
  );

  it.effect(
    "enforces synchronized throughSequence cursor discipline across enrichment, replay, wakeups, and disconnects",
    () => {
      const happyRelay = Shell.familyBox("env-through-happy");
      const partialBox = Shell.box("env-through-partial");
      const wakeupBox = Shell.familyBox("env-through-wakeup");
      const disconnectBox = Shell.familyBox("env-through-disconnect");

      return Story.make({
        name: "shell-through-sequence-discipline",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [happyRelay, partialBox, wakeupBox, disconnectBox],
        seedStorage: (storage) => {
          for (const box of [happyRelay, wakeupBox, disconnectBox]) {
            Shell.seedCache(storage, box, 10_000, FAMILY_ORIGIN);
          }
          Shell.seedCache(storage, partialBox, 10_000, RECENT_ORIGIN);
        },
      })(
        Shell.setClock(NOW),

        // 1. Happy path: enrichment immunity, zero-allocation / zero-save cursor advance, delta+sync bundling,
        // no regression on lower throughSequence, and authoritative snapshot precedence (cross-chunk & same-chunk).
        Shell.open(happyRelay, { transport: "relay", http: "resumable" }),
        Shell.acceptSub(happyRelay, {
          match: {
            afterSequence: 10_000,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
        }),
        Shell.remember(happyRelay, "initial"),

        Shell.pushEnrichment(happyRelay, 10_900),
        Story.advance("1 millis"),
        Shell.expectState(happyRelay, "enrichment does not advance cursor or mark live", (cur) => {
          expect(cur.status).toBe("synchronizing");
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(10_000);
        }),

        Shell.push(happyRelay, Shell.synced(10_900)),
        Shell.expectLive(happyRelay, { sequence: 10_900 }),
        Story.advance("10 seconds"),
        Shell.expectState(
          happyRelay,
          "preserves array references and skips disk write",
          (cur, ctx) => {
            const before = ctx.remembered("initial");
            const after = Option.getOrThrow(cur.snapshot);
            expect(after.projects).toBe(before.projects);
            expect(after.threads).toBe(before.threads);
            expect(after.archivedThreads).toBe(before.archivedThreads);
            expect(ctx.storage.counters.shellSaves).toBe(ctx.lastSaveCount);
          },
        ),

        Shell.reconnect(happyRelay, { minGeneration: 2 }),
        Shell.acceptSub(happyRelay, {
          match: { afterSequence: 10_900, httpSnapshotFallback: true },
        }),
        Shell.push(
          happyRelay,
          Shell.threadUpdated(10_950, { title: "Updated during replay" }),
          Shell.synced(11_001),
        ),
        Shell.expectLive(happyRelay, { sequence: 11_001, threadTitle: "Updated during replay" }),
        Shell.remember(happyRelay, "bundled"),

        Shell.reconnect(happyRelay, { minGeneration: 3 }),
        Shell.acceptSub(happyRelay, { match: { afterSequence: 11_001 } }),
        Shell.push(happyRelay, Shell.synced(10_500)),
        Shell.expectLive(happyRelay, { sequence: 11_001 }),
        Shell.expectState(
          happyRelay,
          "lower throughSequence preserves exact snapshot",
          (cur, { remembered }) => {
            expect(Option.getOrThrow(cur.snapshot)).toBe(remembered("bundled"));
          },
        ),

        Shell.reconnect(happyRelay, { minGeneration: 4 }),
        Shell.acceptSub(happyRelay),
        Shell.push(
          happyRelay,
          Shell.snapshot(11_500, { threads: [{ ...v2ThreadShell, title: "Midstream" }] }),
        ),
        Shell.expectState(happyRelay, "midstream snapshot applied", () => {}, {
          awaitPredicate: (s) =>
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 11_500),
        }),
        Shell.push(happyRelay, Shell.synced(11_900)),
        Shell.expectLive(happyRelay, { sequence: 11_500, threadTitle: "Midstream" }),
        Shell.push(happyRelay, Shell.threadUpdated(11_501, { title: "Live after midstream" })),
        Shell.expectLive(happyRelay, { sequence: 11_501, threadTitle: "Live after midstream" }),

        Shell.reconnect(happyRelay, { minGeneration: 5 }),
        Shell.acceptSub(happyRelay),
        Shell.push(
          happyRelay,
          Shell.snapshot(11_700, {
            threads: [{ ...v2ThreadShell, title: "Authoritative rewind" }],
          }),
          Shell.synced(11_900),
        ),
        Shell.expectLive(happyRelay, { sequence: 11_700, threadTitle: "Authoritative rewind" }),

        // 2. Partial replay + defect stops at last applied delta.
        Shell.open(partialBox),
        Shell.acceptSub(partialBox),
        Shell.push(partialBox, Shell.threadUpdated(10_100, { title: "Partial" })),
        Shell.expectState(partialBox, "partial delta applied", () => {}, {
          awaitPredicate: (s) =>
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === 10_100),
        }),
        Shell.die(partialBox, "replay failed mid-stream"),
        Shell.expectState(partialBox, "defect captured", () => {}, {
          awaitPredicate: (s) => Option.isSome(s.error),
        }),
        Story.advance("250 millis"),
        Shell.acceptSub(partialBox, {
          match: { afterSequence: 10_100, httpSnapshotFallback: true },
        }),
        Shell.push(partialBox, Shell.synced()),
        Shell.expectLive(partialBox, { sequence: 10_100 }),

        // 3. Stale buffered throughSequence on opening session is dropped when application-active replaces attempt.
        Shell.open(wakeupBox, { holdConfig: true }),
        Shell.acceptSub(wakeupBox, { as: "old" }),
        Shell.push(wakeupBox, Shell.synced(12_900)),
        Story.advance("1 millis"),
        Shell.watchTimeline(wakeupBox, { untilLiveSequence: 10_200 }),
        Story.Network.wakeup("application-active"),
        Shell.acceptSub(wakeupBox, {
          match: { afterSequence: 10_000 },
          sameSocketAs: "old",
          differentRequestFrom: "old",
        }),
        Shell.releaseConfig(wakeupBox, { awaitPhase: "connected" }),
        Shell.push(wakeupBox, Shell.synced(10_200)),
        Shell.expectTimeline(wakeupBox, "never observed stale 12_900", (entries) => {
          expect(entries.some((e) => e.sequence === 12_900)).toBe(false);
        }),

        // 4. Disconnected buffered opening completion never commits after drop.
        Shell.open(disconnectBox, { holdConfig: true }),
        Shell.acceptSub(disconnectBox),
        Shell.push(disconnectBox, Shell.synced(10_900)),
        Story.advance("1 millis"),
        Shell.watchTimeline(disconnectBox, { untilLiveSequence: 10_300 }),
        Shell.dropSocket(disconnectBox, { awaitPhase: "cached" }),
        Shell.releaseConfig(disconnectBox),
        Story.advance("1 millis"),
        Shell.expectState(disconnectBox, "cursor stayed at 10_000", (cur) => {
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(10_000);
        }),
        Story.advance("3 seconds"),
        Story.Client.awaitConnected(disconnectBox),
        Shell.acceptSub(disconnectBox, { match: { afterSequence: 10_000 } }),
        Shell.push(disconnectBox, Shell.synced(10_300)),
        Shell.expectTimeline(
          disconnectBox,
          "never observed 10_900 or premature live",
          (entries) => {
            expect(entries.some((e) => e.sequence === 10_900)).toBe(false);
            expect(entries.slice(0, -1).some((e) => e.status === "live")).toBe(false);
          },
        ),
      );
    },
  );

  it.effect(
    "ignores stale absent patches, reloads HTTP on live missing active thread.patched, and invalidates same-chunk batches",
    () => {
      const livePatchBox = Shell.box("env-missing-patch-live");
      const sameChunkRelay = Shell.familyBox("env-missing-patch-chunk");

      return Story.make({
        name: "shell-missing-patch-invalidation",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [livePatchBox, sameChunkRelay],
        seedStorage: (storage) => {
          Shell.seedCache(storage, livePatchBox, CACHED_SEQUENCE, RECENT_ORIGIN);
          Shell.seedCache(storage, sameChunkRelay, 10_000, FAMILY_ORIGIN);
        },
      })(
        Shell.setClock(NOW),

        // 1. Stale absent patch is ignored; live absent patch stops cursor and forces full HTTP reload.
        Shell.open(livePatchBox, { http: "snapshot" }),
        Shell.acceptSub(livePatchBox),
        Shell.push(livePatchBox, Shell.synced()),
        Shell.expectLive(livePatchBox, { sequence: CACHED_SEQUENCE }),

        Shell.push(
          livePatchBox,
          Shell.threadPatched(CACHED_SEQUENCE, "thread-missing", { title: "Stale ghost" }),
          Shell.threadPatched(CACHED_SEQUENCE + 1, v2ThreadShell.id, { title: "Patched title" }),
        ),
        Shell.expectLive(livePatchBox, {
          sequence: CACHED_SEQUENCE + 1,
          threadTitle: "Patched title",
        }),
        Shell.expectState(livePatchBox, "no reload for stale absent patch", (_cur, ctx) => {
          expect(ctx.httpQueries).toHaveLength(0);
          expect(ctx.subCount).toBe(1);
        }),

        Shell.push(
          livePatchBox,
          Shell.threadPatched(CACHED_SEQUENCE + 2, "thread-missing", { title: "Missing target" }),
          Shell.cursor(CACHED_SEQUENCE + 3),
        ),
        Shell.acceptSub(livePatchBox, {
          exact: {
            afterSequence: HTTP_SEQUENCE,
            knownProjectIdentities: "identities-1",
            ...SHELL_WIRE_FLAGS,
            requestCompletionMarker: true,
          },
        }),
        Shell.push(livePatchBox, Shell.synced()),
        Shell.expectLive(livePatchBox, { sequence: HTTP_SEQUENCE, generationBumped: true }),

        // 2. Same-chunk [validDelta, missingPatch, synchronized(throughSequence)] invalidates whole batch before commit.
        Shell.open(sameChunkRelay, {
          transport: "relay",
          http: {
            kind: "custom",
            gate: true,
            resumableOnResumeFrom: true,
            snapshot: { ...v2ShellSnapshot, snapshotSequence: 12_000 },
            projectIdentities: "identities-reload",
          },
        }),
        Shell.acceptSub(sameChunkRelay, {
          match: { afterSequence: 10_000, httpSnapshotFallback: true, ...SHELL_WIRE_FLAGS },
        }),
        Shell.push(
          sameChunkRelay,
          Shell.threadUpdated(10_050, { title: "Should not commit before missing patch" }),
          Shell.threadPatched(10_100, "thread-missing-in-replay", {
            title: "Missing during replay",
          }),
          Shell.synced(10_900),
        ),
        Shell.awaitHttpStarted(sameChunkRelay),
        Shell.push(sameChunkRelay, Shell.synced(11_500)),
        Story.advance("1 millis"),
        Shell.expectState(sameChunkRelay, "batch and trailing synchronized held back", (cur) => {
          expect(cur.status).toBe("synchronizing");
          expect(Option.getOrThrow(cur.snapshot).snapshotSequence).toBe(10_000);
          expect(Option.getOrThrow(cur.snapshot).threads[0]?.title).toBe(v2ThreadShell.title);
        }),
        Shell.releaseHttp(sameChunkRelay),
        Shell.acceptSub(sameChunkRelay, {
          exact: {
            afterSequence: 12_000,
            knownProjectIdentities: "identities-reload",
            ...FAMILY_FLAGS,
            ...SHELL_WIRE_FLAGS,
            requestCompletionMarker: true,
          },
        }),
        Shell.push(sameChunkRelay, Shell.synced()),
        Shell.expectLive(sameChunkRelay, { sequence: 12_000 }),
      );
    },
  );
});
