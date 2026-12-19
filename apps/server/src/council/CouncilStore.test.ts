import {
  COUNCIL_SESSION_TRANSITIONS,
  CouncilEventId,
  CouncilFindingId,
  CouncilMessageId,
  CouncilParticipantId,
  CouncilSessionId,
  type CouncilMode,
  type CouncilSessionStatus,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CouncilStore from "./CouncilStore.ts";

const makeTestLayer = () =>
  CouncilStore.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

const PROJECT_A = ProjectId.make("proj-a");
const PROJECT_B = ProjectId.make("proj-b");
const THREAD_HOST = ThreadId.make("thread-host");
const THREAD_REV = ThreadId.make("thread-rev");
const PROVIDER_CODEX = ProviderInstanceId.make("codex");
const PROVIDER_CLAUDE = ProviderInstanceId.make("claude");

const ALL_STATUSES: ReadonlyArray<CouncilSessionStatus> = [
  "created",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
];

describe("CouncilStore", () => {
  it.effect("creates sessions in all modes, snapshots state, and handles idempotency", () =>
    Effect.gen(function* () {
      const store = yield* CouncilStore.CouncilStore;
      const modes: ReadonlyArray<CouncilMode> = ["ask", "backforth", "handoff", "loop"];
      for (const mode of modes) {
        const session = yield* store.createSession({
          sessionId: CouncilSessionId.make(`s-${mode}`),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode,
          title: `Session ${mode}`,
          idempotencyKey: `key-${mode}`,
          initialHost: {
            participantId: CouncilParticipantId.make(`h-${mode}`),
            providerInstanceId: PROVIDER_CODEX,
            modelId: "gpt-5",
            threadId: THREAD_HOST,
            status: "ready",
          },
        });
        assert.strictEqual(session.mode, mode);
        assert.strictEqual(session.status, "created");
        assert.strictEqual(session.revision, 1);
      }

      const other = yield* store.createSession({
        sessionId: CouncilSessionId.make("s-other"),
        projectId: PROJECT_B,
        hostThreadId: THREAD_HOST,
        mode: "ask",
        title: "Other project",
      });
      assert.strictEqual(other.projectId, PROJECT_B);

      const listed = yield* store.listSessions(PROJECT_A);
      assert.strictEqual(listed.length, 4);

      const retriedById = yield* store.createSession({
        sessionId: CouncilSessionId.make("s-ask"),
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "ask",
        title: "Session ask",
        idempotencyKey: "key-ask",
        initialHost: {
          participantId: CouncilParticipantId.make("h-ask"),
          providerInstanceId: PROVIDER_CODEX,
          modelId: "gpt-5",
          threadId: THREAD_HOST,
          status: "ready",
        },
      });
      assert.strictEqual(retriedById.sessionId, "s-ask");

      const retriedByKey = yield* store.createSession({
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "ask",
        title: "Session ask",
        idempotencyKey: "key-ask",
      });
      assert.strictEqual(retriedByKey.sessionId, "s-ask");

      const conflictId = yield* Effect.flip(
        store.createSession({
          sessionId: CouncilSessionId.make("s-ask"),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "loop",
          title: "Conflicting mode",
          idempotencyKey: "key-ask",
        }),
      );
      assert.strictEqual(conflictId._tag, "CouncilConflictError");

      const conflictKey = yield* Effect.flip(
        store.createSession({
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Different title",
          idempotencyKey: "key-ask",
        }),
      );
      assert.strictEqual(conflictKey._tag, "CouncilConflictError");

      const snapshot = yield* store.getSessionSnapshot(CouncilSessionId.make("s-ask"));
      assert.strictEqual(snapshot.participants.length, 1);
      assert.strictEqual(snapshot.participants[0]?.role, "host");
      assert.strictEqual(snapshot.messages.length, 0);
      assert.strictEqual(snapshot.findings.length, 0);
      assert.strictEqual(snapshot.latestEventSequence, 2);

      const events = yield* store.listEvents(CouncilSessionId.make("s-ask"));
      assert.deepStrictEqual(
        events.map((event) => [event.sequence, event.type]),
        [
          [1, "session.created"],
          [2, "participant.created"],
        ],
      );
    }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect("manages participants, rejects duplicate hosts and cross-session references", () =>
    Effect.gen(function* () {
      const store = yield* CouncilStore.CouncilStore;
      const s1 = yield* store.createSession({
        sessionId: CouncilSessionId.make("s1"),
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "loop",
        title: "Loop session",
      });
      const s2 = yield* store.createSession({
        sessionId: CouncilSessionId.make("s2"),
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "ask",
        title: "Second session",
      });

      const host = yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-host"),
        sessionId: s1.sessionId,
        role: "host",
        providerInstanceId: PROVIDER_CODEX,
      });
      yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-rev-1"),
        sessionId: s1.sessionId,
        role: "reviewer",
        providerInstanceId: PROVIDER_CLAUDE,
        threadId: THREAD_REV,
      });
      yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-rev-2"),
        sessionId: s1.sessionId,
        role: "reviewer",
      });
      yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-builder"),
        sessionId: s1.sessionId,
        role: "builder",
      });
      yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-inspector"),
        sessionId: s1.sessionId,
        role: "inspector",
      });
      yield* store.addParticipant({
        participantId: CouncilParticipantId.make("p-s2-host"),
        sessionId: s2.sessionId,
        role: "host",
      });

      const secondHost = yield* Effect.flip(
        store.addParticipant({ sessionId: s1.sessionId, role: "host" }),
      );
      assert.strictEqual(secondHost._tag, "CouncilConflictError");
      if (secondHost._tag === "CouncilConflictError") {
        assert.strictEqual(secondHost.reason, "multiple_hosts");
      }

      const missingSession = yield* Effect.flip(
        store.addParticipant({
          sessionId: CouncilSessionId.make("missing"),
          role: "reviewer",
        }),
      );
      assert.strictEqual(missingSession._tag, "CouncilSessionNotFoundError");

      const crossSessionUpdate = yield* Effect.flip(
        store.updateParticipantStatus({
          participantId: CouncilParticipantId.make("p-s2-host"),
          sessionId: s1.sessionId,
          status: "running",
        }),
      );
      assert.strictEqual(crossSessionUpdate._tag, "CouncilConflictError");

      const statusEventId = CouncilEventId.make("ev-part-ready");
      const updated = yield* store.updateParticipantStatus({
        participantId: host.participantId,
        sessionId: s1.sessionId,
        status: "ready",
        eventId: statusEventId,
      });
      assert.strictEqual(updated.status, "ready");
      const replayed = yield* store.updateParticipantStatus({
        participantId: host.participantId,
        sessionId: s1.sessionId,
        status: "ready",
        eventId: statusEventId,
      });
      assert.strictEqual(replayed.status, "ready");

      const fetched = yield* store.getParticipant(host.participantId);
      assert.strictEqual(fetched.status, "ready");
      const list = yield* store.listParticipants(s1.sessionId);
      assert.deepStrictEqual(
        list.map((participant) => participant.participantId),
        ["p-host", "p-rev-1", "p-rev-2", "p-builder", "p-inspector"],
      );
      const events = yield* store.listEvents(s1.sessionId);
      assert.strictEqual(events.filter((event) => event.eventId === statusEventId).length, 1);
    }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect("appends messages chronologically, preserves content, and rejects conflicts", () =>
    Effect.gen(function* () {
      const store = yield* CouncilStore.CouncilStore;
      const s1 = yield* store.createSession({
        sessionId: CouncilSessionId.make("s1"),
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "backforth",
        title: "Debate",
        initialHost: { participantId: CouncilParticipantId.make("p1") },
      });
      const s2 = yield* store.createSession({
        sessionId: CouncilSessionId.make("s2"),
        projectId: PROJECT_A,
        hostThreadId: THREAD_HOST,
        mode: "ask",
        title: "Other",
        initialHost: { participantId: CouncilParticipantId.make("p2") },
      });

      const exactContent = "  line 1\n\tline 2  \n";
      const m1 = yield* store.appendMessage({
        messageId: CouncilMessageId.make("m1"),
        sessionId: s1.sessionId,
        participantId: CouncilParticipantId.make("p1"),
        round: 0,
        content: exactContent,
        metadata: { b: 2, a: 1 },
      });
      yield* TestClock.adjust("1 second");
      yield* store.appendMessage({
        messageId: CouncilMessageId.make("m2"),
        sessionId: s1.sessionId,
        participantId: CouncilParticipantId.make("p1"),
        round: 1,
        content: "round 1 reply",
      });

      const retry = yield* store.appendMessage({
        messageId: CouncilMessageId.make("m1"),
        sessionId: s1.sessionId,
        participantId: CouncilParticipantId.make("p1"),
        round: 0,
        content: exactContent,
        metadata: { a: 1, b: 2 },
      });
      assert.strictEqual(retry.messageId, m1.messageId);
      assert.strictEqual(retry.content, exactContent);

      const dupConflict = yield* Effect.flip(
        store.appendMessage({
          messageId: CouncilMessageId.make("m1"),
          sessionId: s1.sessionId,
          participantId: CouncilParticipantId.make("p1"),
          round: 0,
          content: "mutated",
        }),
      );
      assert.strictEqual(dupConflict._tag, "CouncilConflictError");

      const badRound = yield* Effect.flip(
        store.appendMessage({
          sessionId: s1.sessionId,
          participantId: CouncilParticipantId.make("p1"),
          round: -1,
          content: "nope",
        }),
      );
      assert.strictEqual(badRound._tag, "CouncilValidationError");

      const crossSession = yield* Effect.flip(
        store.appendMessage({
          sessionId: s1.sessionId,
          participantId: CouncilParticipantId.make("p2"),
          round: 0,
          content: "cross",
        }),
      );
      assert.strictEqual(crossSession._tag, "CouncilConflictError");
      assert.strictEqual((yield* store.listMessages(s2.sessionId)).length, 0);

      const messages = yield* store.listMessages(s1.sessionId);
      assert.deepStrictEqual(
        messages.map((message) => [message.messageId, message.round, message.content]),
        [
          ["m1", 0, exactContent],
          ["m2", 1, "round 1 reply"],
        ],
      );
      const events = yield* store.listEvents(s1.sessionId);
      assert.strictEqual(events.filter((event) => event.type === "message.created").length, 2);
    }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect(
    "persists findings across severities and updates dispositions without altering evidence",
    () =>
      Effect.gen(function* () {
        const store = yield* CouncilStore.CouncilStore;
        const s1 = yield* store.createSession({
          sessionId: CouncilSessionId.make("s1"),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "loop",
          title: "Findings",
          initialHost: { participantId: CouncilParticipantId.make("p1") },
        });
        yield* store.createSession({
          sessionId: CouncilSessionId.make("s2"),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Other",
          initialHost: { participantId: CouncilParticipantId.make("p2") },
        });

        const fHigh = yield* store.addFinding({
          findingId: CouncilFindingId.make("f-high"),
          sessionId: s1.sessionId,
          participantId: CouncilParticipantId.make("p1"),
          severity: "high",
          path: "src/a.ts",
          evidence: "unbounded write",
          proposedFix: "wrap in transaction",
        });
        yield* store.addFinding({
          findingId: CouncilFindingId.make("f-med"),
          sessionId: s1.sessionId,
          severity: "medium",
          evidence: "missing index",
          proposedFix: "add index",
        });
        yield* store.addFinding({
          findingId: CouncilFindingId.make("f-low"),
          sessionId: s1.sessionId,
          severity: "low",
          evidence: "minor naming",
          proposedFix: "rename helper",
        });
        assert.strictEqual(fHigh.disposition, "pending");

        const retry = yield* store.addFinding({
          findingId: CouncilFindingId.make("f-high"),
          sessionId: s1.sessionId,
          participantId: CouncilParticipantId.make("p1"),
          severity: "high",
          path: "src/a.ts",
          evidence: "unbounded write",
          proposedFix: "wrap in transaction",
        });
        assert.strictEqual(retry.findingId, "f-high");

        const conflict = yield* Effect.flip(
          store.addFinding({
            findingId: CouncilFindingId.make("f-high"),
            sessionId: s1.sessionId,
            participantId: CouncilParticipantId.make("p1"),
            severity: "low",
            path: "src/a.ts",
            evidence: "changed",
            proposedFix: "wrap in transaction",
          }),
        );
        assert.strictEqual(conflict._tag, "CouncilConflictError");

        const cross = yield* Effect.flip(
          store.addFinding({
            sessionId: s1.sessionId,
            participantId: CouncilParticipantId.make("p2"),
            severity: "high",
            evidence: "cross",
            proposedFix: "reject",
          }),
        );
        assert.strictEqual(cross._tag, "CouncilConflictError");

        const dispEvent = CouncilEventId.make("ev-disp-1");
        const updated = yield* store.updateFindingDisposition({
          findingId: fHigh.findingId,
          sessionId: s1.sessionId,
          disposition: "accepted",
          eventId: dispEvent,
        });
        assert.strictEqual(updated.disposition, "accepted");
        assert.strictEqual(updated.evidence, "unbounded write");
        assert.strictEqual(updated.proposedFix, "wrap in transaction");

        yield* store.updateFindingDisposition({
          findingId: fHigh.findingId,
          sessionId: s1.sessionId,
          disposition: "accepted",
          eventId: dispEvent,
        });

        const highAccepted = yield* store.listFindings(s1.sessionId, {
          severity: "high",
          disposition: "accepted",
        });
        assert.strictEqual(highAccepted.length, 1);
        const events = yield* store.listEvents(s1.sessionId);
        assert.strictEqual(events.filter((event) => event.eventId === dispEvent).length, 1);
      }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect("enforces the complete 6x6 session lifecycle transition matrix", () =>
    Effect.gen(function* () {
      const store = yield* CouncilStore.CouncilStore;

      const reach = Effect.fnUntraced(function* (id: string, target: CouncilSessionStatus) {
        const sessionId = CouncilSessionId.make(id);
        yield* store.createSession({
          sessionId,
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "loop",
          title: id,
        });
        if (target === "created") return sessionId;
        if (target === "running") {
          yield* store.transitionSession({ sessionId, toStatus: "running" });
          return sessionId;
        }
        if (target === "waiting_approval") {
          yield* store.transitionSession({ sessionId, toStatus: "running" });
          yield* store.transitionSession({ sessionId, toStatus: "waiting_approval" });
          return sessionId;
        }
        if (target === "completed") {
          yield* store.transitionSession({ sessionId, toStatus: "running" });
          yield* store.transitionSession({ sessionId, toStatus: "completed" });
          return sessionId;
        }
        yield* store.transitionSession({
          sessionId,
          toStatus: target,
          failureReason: target === "failed" ? "boom" : null,
        });
        return sessionId;
      });

      for (const from of ALL_STATUSES) {
        for (const to of ALL_STATUSES) {
          const allowed = COUNCIL_SESSION_TRANSITIONS[from].includes(to);
          const sessionId = yield* reach(`lc-${from}-${to}`, from);
          const before = yield* store.getSession(sessionId);
          const beforeEvents = yield* store.listEvents(sessionId);
          yield* TestClock.adjust("1 second");

          const outcome = yield* Effect.exit(
            store.transitionSession({
              sessionId,
              toStatus: to,
              expectedRevision: before.revision,
              ...(to === "failed" ? { failureReason: "provider crashed" } : {}),
            }),
          );

          if (allowed) {
            assert.isTrue(Exit.isSuccess(outcome), `${from} -> ${to} should succeed`);
            if (Exit.isSuccess(outcome)) {
              assert.strictEqual(outcome.value.status, to);
              assert.strictEqual(outcome.value.revision, before.revision + 1);
              assert.notStrictEqual(outcome.value.updatedAt, before.updatedAt);
              if (to === "failed") {
                assert.strictEqual(outcome.value.failureReason, "provider crashed");
              }
            }
            const afterEvents = yield* store.listEvents(sessionId);
            assert.strictEqual(afterEvents.length, beforeEvents.length + 1);
            assert.strictEqual(afterEvents.at(-1)?.type, "session.status_changed");
          } else {
            assert.isTrue(Exit.isFailure(outcome), `${from} -> ${to} should fail`);
            const afterEvents = yield* store.listEvents(sessionId);
            assert.strictEqual(afterEvents.length, beforeEvents.length);
          }
        }
      }
    }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect(
    "rolls back entity mutations when event insertion fails and filters events by cursor",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* CouncilStore.CouncilStore;
        const s1 = yield* store.createSession({
          sessionId: CouncilSessionId.make("s1"),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Rollback test",
          initialHost: { participantId: CouncilParticipantId.make("p1") },
        });
        const s2 = yield* store.createSession({
          sessionId: CouncilSessionId.make("s2"),
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Other session",
        });

        yield* sql`
        CREATE TRIGGER fail_council_event_insert
        BEFORE INSERT ON council_events
        WHEN NEW.session_id = 's1' AND NEW.event_type IN ('message.created', 'session.status_changed', 'finding.created')
        BEGIN
          SELECT RAISE(ABORT, 'event write rejected');
        END
      `;

        const msgFail = yield* Effect.exit(
          store.appendMessage({
            messageId: CouncilMessageId.make("m-rolled-back"),
            sessionId: s1.sessionId,
            participantId: CouncilParticipantId.make("p1"),
            round: 0,
            content: "should roll back",
          }),
        );
        assert.isTrue(Exit.isFailure(msgFail));
        assert.strictEqual((yield* store.listMessages(s1.sessionId)).length, 0);

        const transitionFail = yield* Effect.exit(
          store.transitionSession({ sessionId: s1.sessionId, toStatus: "running" }),
        );
        assert.isTrue(Exit.isFailure(transitionFail));
        assert.strictEqual((yield* store.getSession(s1.sessionId)).status, "created");
        assert.strictEqual((yield* store.getSession(s1.sessionId)).revision, 1);

        const findingFail = yield* Effect.exit(
          store.addFinding({
            findingId: CouncilFindingId.make("f-rolled-back"),
            sessionId: s1.sessionId,
            severity: "high",
            evidence: "ev",
            proposedFix: "fix",
          }),
        );
        assert.isTrue(Exit.isFailure(findingFail));
        assert.strictEqual((yield* store.listFindings(s1.sessionId)).length, 0);

        const afterFirst = yield* store.listEvents(s1.sessionId, 1);
        assert.deepStrictEqual(
          afterFirst.map((event) => [event.sequence, event.type]),
          [[2, "participant.created"]],
        );
        const s2Events = yield* store.listEvents(s2.sessionId);
        assert.deepStrictEqual(
          s2Events.map((event) => event.sessionId),
          ["s2"],
        );
      }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect("persists state and rebuilds snapshots after recreating CouncilStore on disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-council-store-" });
      const dbPath = path.join(tempDir, "council.sqlite");

      const layerForDb = () =>
        CouncilStore.layer.pipe(
          Layer.provide(SqlitePersistence.layerFromPath(dbPath)),
          Layer.provide(NodeCrypto.layerSecureRandom),
        );

      const sessionId = CouncilSessionId.make("persist-s1");
      yield* Effect.gen(function* () {
        const store = yield* CouncilStore.CouncilStore;
        yield* store.createSession({
          sessionId,
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "handoff",
          title: "Persistent",
          initialHost: { participantId: CouncilParticipantId.make("persist-h1") },
        });
        yield* store.transitionSession({ sessionId, toStatus: "running", expectedRevision: 1 });
        yield* store.appendMessage({
          messageId: CouncilMessageId.make("persist-m1"),
          sessionId,
          participantId: CouncilParticipantId.make("persist-h1"),
          round: 0,
          content: "survives restart",
        });
        yield* store.addFinding({
          findingId: CouncilFindingId.make("persist-f1"),
          sessionId,
          participantId: CouncilParticipantId.make("persist-h1"),
          severity: "medium",
          evidence: "kept",
          proposedFix: "none",
        });
      }).pipe(Effect.scoped, Effect.provide(layerForDb()));

      yield* Effect.gen(function* () {
        const store = yield* CouncilStore.CouncilStore;
        const snapshot = yield* store.getSessionSnapshot(sessionId);
        assert.strictEqual(snapshot.session.status, "running");
        assert.strictEqual(snapshot.session.revision, 2);
        assert.strictEqual(snapshot.participants.length, 1);
        assert.strictEqual(snapshot.messages[0]?.content, "survives restart");
        assert.strictEqual(snapshot.findings[0]?.evidence, "kept");
        assert.strictEqual(snapshot.latestEventSequence, 5);
        assert.strictEqual((yield* store.listEvents(sessionId)).length, 5);
      }).pipe(Effect.scoped, Effect.provide(layerForDb()));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes concurrent writes without sequence collisions or lost session updates",
    () =>
      Effect.gen(function* () {
        const store = yield* CouncilStore.CouncilStore;
        const sessionId = CouncilSessionId.make("concurrent-s1");
        const participantId = CouncilParticipantId.make("concurrent-h1");
        yield* store.createSession({
          sessionId,
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "backforth",
          title: "Concurrency",
          initialHost: { participantId },
        });

        yield* Effect.all(
          Array.from({ length: 20 }, (_, index) =>
            store.appendMessage({
              messageId: CouncilMessageId.make(`cm-${index}`),
              sessionId,
              participantId,
              round: index % 4,
              content: `msg-${index}`,
            }),
          ),
          { concurrency: "unbounded" },
        );

        const races = yield* Effect.forEach(
          ["running", "failed", "cancelled"] as const,
          (toStatus) =>
            Effect.exit(store.transitionSession({ sessionId, toStatus, expectedRevision: 1 })),
          { concurrency: "unbounded" },
        );

        const winners = races.filter(Exit.isSuccess);
        const losers = races.filter(Exit.isFailure);
        assert.strictEqual(winners.length, 1);
        assert.strictEqual(losers.length, 2);

        const snapshot = yield* store.getSessionSnapshot(sessionId);
        assert.strictEqual(snapshot.messages.length, 20);
        assert.strictEqual(snapshot.session.revision, 2);

        const events = yield* store.listEvents(sessionId);
        assert.strictEqual(events.length, 23);
        assert.deepStrictEqual(
          events.map((event) => event.sequence),
          Array.from({ length: 23 }, (_, index) => index + 1),
        );
        assert.strictEqual(
          events.filter((event) => event.type === "session.status_changed").length,
          1,
        );
      }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );

  it.effect(
    "publishes filtered change notices only after commit and skips rolled-back writes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* CouncilStore.CouncilStore;

        const targetSessionId = CouncilSessionId.make("sub-s1");
        const otherSessionId = CouncilSessionId.make("sub-s2");
        const collectedFiber = yield* store
          .subscribeChanges({ projectId: PROJECT_A, sessionId: targetSessionId })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;

        yield* store.createSession({
          sessionId: otherSessionId,
          projectId: PROJECT_B,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Unrelated project",
        });
        yield* store.createSession({
          sessionId: targetSessionId,
          projectId: PROJECT_A,
          hostThreadId: THREAD_HOST,
          mode: "ask",
          title: "Watched session",
          initialHost: { participantId: CouncilParticipantId.make("sub-h1") },
        });

        yield* sql`
          CREATE TRIGGER fail_sub_event_insert
          BEFORE INSERT ON council_events
          WHEN NEW.session_id = 'sub-s1' AND NEW.event_type = 'message.created'
          BEGIN
            SELECT RAISE(ABORT, 'event write rejected');
          END
        `;
        const failedWrite = yield* Effect.exit(
          store.appendMessage({
            messageId: CouncilMessageId.make("sub-m-fail"),
            sessionId: targetSessionId,
            participantId: CouncilParticipantId.make("sub-h1"),
            round: 0,
            content: "rolled back",
          }),
        );
        assert.isTrue(Exit.isFailure(failedWrite));

        yield* store.transitionSession({
          sessionId: targetSessionId,
          toStatus: "running",
          expectedRevision: 1,
        });

        const notices = Array.from(yield* Fiber.join(collectedFiber));
        assert.deepStrictEqual(notices, [
          { projectId: PROJECT_A, sessionId: targetSessionId, sequence: 2 },
          { projectId: PROJECT_A, sessionId: targetSessionId, sequence: 3 },
        ]);
      }).pipe(Effect.provide(Layer.fresh(makeTestLayer()))),
  );
});
