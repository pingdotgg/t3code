import { AuthSessionId, type AuthClientSession } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as Admission from "./QuietRestartAdmission.ts";
import {
  isOtherConnectedClientSession,
  makeWithDeps,
  queryHasActiveWork,
  runIdleStateSync,
} from "./QuietRestartGate.ts";

const now = DateTime.makeUnsafe("2026-12-03T12:00:00.000Z");

function makeSession(overrides: Partial<AuthClientSession> = {}): AuthClientSession {
  return {
    sessionId: AuthSessionId.make("sess-1"),
    subject: "desktop",
    scopes: [],
    method: "bearer-access-token",
    client: {
      deviceType: "desktop",
      ipAddress: "127.0.0.1",
    },
    issuedAt: now,
    expiresAt: now,
    lastConnectedAt: now,
    connected: true,
    current: false,
    ...overrides,
  };
}

describe("isOtherConnectedClientSession", () => {
  const desktopShell = makeSession({ subject: "desktop-bootstrap" });

  it("ignores disconnected sessions and this desktop shell's own session", () => {
    assert.isFalse(isOtherConnectedClientSession(desktopShell));
    assert.isFalse(
      isOtherConnectedClientSession(makeSession({ connected: false, method: "dpop-access-token" })),
    );
  });

  it("counts every other connected session, including loopback bearer sessions", () => {
    // Another machine's desktop over its own SSH tunnel, or a local paired browser.
    assert.isTrue(isOtherConnectedClientSession(makeSession({ subject: "one-time-token" })));
    assert.isTrue(
      isOtherConnectedClientSession(
        makeSession({ method: "browser-session-cookie", subject: "one-time-token" }),
      ),
    );
    assert.isTrue(isOtherConnectedClientSession(makeSession({ method: "dpop-access-token" })));
  });
});

describe("QuietRestartGate", () => {
  it.effect(
    "publishes update marker and sets draining on full admission, and clears on lease release",
    () =>
      Effect.gen(function* () {
        const markerPublishes = yield* Ref.make(0);
        const admission = yield* Admission.make();
        const gate = yield* makeWithDeps(
          {
            hasActiveRun: Effect.succeed(false),
            remoteClientCount: Effect.succeed(0),
            hasRunningTerminalSubprocess: Effect.succeed(false),
            publishUpdateMarker: Ref.update(markerPublishes, (n) => n + 1),
          },
          admission,
        );

        const request = {
          version: 1,
          type: "quietRestartProbe",
          requestId: "req-full",
        } as const;

        const busy = yield* admission.admit("active_run", gate.probe(request));
        assert.equal(busy.admitted, false);
        assert.deepEqual(busy.blockers, ["active_run"]);

        const res = yield* gate.probe(request);

        assert.equal(res.admitted, true);
        assert.equal(yield* Ref.get(markerPublishes), 1);
        assert.equal(yield* admission.isDraining, true);

        for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
          const work = admission.admit(kind, Effect.succeed("started"));
          const refusal = yield* Effect.flip(work);
          assert.instanceOf(refusal, Admission.QuietRestartDrainingError);
        }

        yield* gate.releaseLease("another-request");
        assert.equal(yield* admission.isDraining, true);
        yield* gate.releaseLease("req-full");
        assert.equal(yield* admission.isDraining, false);
        for (const kind of ["active_run", "terminal_process", "remote_client"] as const) {
          assert.equal(yield* admission.admit(kind, Effect.succeed("started")), "started");
        }
      }),
  );

  it.effect("fences admission from the final idle sample through backend stop", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const idleSampled = yield* Deferred.make<void>();
      const continueProbe = yield* Deferred.make<void>();
      const workStarted = yield* Ref.make(false);
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Deferred.succeed(idleSampled, undefined).pipe(
            Effect.andThen(Deferred.await(continueProbe)),
            Effect.as(false),
          ),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const probe = yield* gate
        .probe({
          version: 1,
          type: "quietRestartProbe",
          requestId: "stop",
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(idleSampled);
      const work = admission.admit("active_run", Ref.set(workStarted, true));
      const competingRun = yield* Effect.flip(work).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(continueProbe, undefined);

      assert.isTrue((yield* Fiber.join(probe)).admitted);
      assert.instanceOf(yield* Fiber.join(competingRun), Admission.QuietRestartDrainingError);
      assert.instanceOf(yield* Effect.flip(work), Admission.QuietRestartDrainingError);
      assert.isFalse(yield* Ref.get(workStarted));

      // The desktop abandoned the stop, so its matching release reopens admission.
      yield* gate.releaseLease("stop");
      yield* work;
      assert.isTrue(yield* Ref.get(workStarted));
    }),
  );

  it.effect("retries refused work through release listeners when the lease is released", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const retries = yield* Ref.make(0);
      yield* admission.onLeaseReleased(Ref.update(retries, (n) => n + 1));
      yield* admission.onLeaseReleased(Effect.die("listener failed"));
      yield* admission.onLeaseReleased(Ref.update(retries, (n) => n + 1));
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );

      const res = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-retry",
      });
      assert.isTrue(res.admitted);
      assert.instanceOf(
        yield* Effect.flip(admission.admit("active_run", Effect.void)),
        Admission.QuietRestartDrainingError,
      );

      yield* gate.releaseLease("another-request");
      assert.equal(yield* Ref.get(retries), 0);
      yield* gate.releaseLease("req-retry");
      assert.equal(yield* Ref.get(retries), 2);
      yield* gate.releaseLease("req-retry");
      assert.equal(yield* Ref.get(retries), 2);
    }),
  );

  it.effect("samples nothing until a probe is refused, then reports idle once", () =>
    Effect.gen(function* () {
      const busy = yield* Ref.make(true);
      const samples = yield* Ref.make(0);
      const gate = yield* makeWithDeps({
        hasActiveRun: Ref.update(samples, (n) => n + 1).pipe(Effect.andThen(Ref.get(busy))),
        remoteClientCount: Effect.succeed(0),
        hasRunningTerminalSubprocess: Effect.succeed(false),
        publishUpdateMarker: Effect.void,
      });

      // "Notify only": no probe, so run, session and terminal triggers neither sample nor push.
      assert.isFalse(yield* gate.takeIdleAfterRefusal);
      yield* Ref.set(busy, false);
      assert.isFalse(yield* gate.takeIdleAfterRefusal);
      assert.equal(yield* Ref.get(samples), 0);

      yield* Ref.set(busy, true);
      const refused = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-busy",
      });
      assert.isFalse(refused.admitted);
      assert.isFalse(yield* gate.takeIdleAfterRefusal);
      yield* Ref.set(busy, false);
      assert.isTrue(yield* gate.takeIdleAfterRefusal);
      assert.isFalse(yield* gate.takeIdleAfterRefusal);
      // The probe, the busy check, and the idle check; the last call did not sample.
      assert.equal(yield* Ref.get(samples), 3);
    }),
  );

  it.effect("pushes idle when the server is already idle at the time of a refusal", () =>
    Effect.gen(function* () {
      const admission = yield* Admission.make();
      const pushes = yield* Queue.unbounded<void>();
      const gate = yield* makeWithDeps(
        {
          hasActiveRun: Effect.succeed(false),
          remoteClientCount: Effect.succeed(0),
          hasRunningTerminalSubprocess: Effect.succeed(false),
          publishUpdateMarker: Effect.void,
        },
        admission,
      );
      yield* runIdleStateSync({
        gate,
        triggers: [],
        notifyIdle: Queue.offer(pushes, undefined).pipe(Effect.asVoid),
      }).pipe(Effect.forkScoped({ startImmediately: true }));

      // In-flight work refuses the probe while the sampled state is idle, so the refusal alone
      // must trigger the push; no run, session or terminal event follows.
      const proceed = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const work = yield* admission
        .admit(
          "active_run",
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const refused = yield* gate.probe({
        version: 1,
        type: "quietRestartProbe",
        requestId: "req-in-flight",
      });
      assert.isFalse(refused.admitted);
      yield* Deferred.succeed(proceed, undefined);
      yield* Fiber.join(work);

      yield* Queue.take(pushes);
      assert.isFalse(yield* gate.takeIdleAfterRefusal);
    }),
  );
});

describe("queryHasActiveWork", () => {
  const noSessionWork = { hasPendingBackgroundWork: Effect.succeed(false) };

  it.effect("reports a background task roster that outlives its completed root run", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const insertProviderThread = (id: string, payload: unknown) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json)
        VALUES (${id}, 'thread-1', 'claudeAgent', 'idle', '2026-01-01', ${JSON.stringify(payload)})
      `;

      assert.isFalse(yield* queryHasActiveWork(sql, noSessionWork));
      yield* insertProviderThread("provider-thread-empty", { pendingBackgroundTasks: [] });
      assert.isFalse(yield* queryHasActiveWork(sql, noSessionWork));
      yield* insertProviderThread("provider-thread-live", {
        pendingBackgroundTasks: [{ taskId: "task-1", runId: "run-1" }],
      });
      assert.isTrue(yield* queryHasActiveWork(sql, noSessionWork));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("counts a run that waits for the user as active", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-1', 'thread-1', 1, 'claudeAgent', 'waiting', '2026-01-01', '{}')
      `;
      assert.isTrue(yield* queryHasActiveWork(sql, noSessionWork));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("counts background work a live provider session reports but has not recorded", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(
        yield* queryHasActiveWork(sql, { hasPendingBackgroundWork: Effect.succeed(true) }),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
