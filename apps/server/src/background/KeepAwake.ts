import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "../orchestration-v2/pullRequestWatch.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import { holdWindowsSleepInhibitorNative } from "./windowsKeepAwake.ts";

// Bridges gaps between back-to-back runs, so a long-idle machine does not sleep mid-queue.
const RELEASE_GRACE = Duration.seconds(60);

// Long enough for most commands that print nothing while another part of the agent waits.
const QUIET_WITH_OPEN_REQUEST = Duration.minutes(5);

// Events that can change whether any run, background task or checks-pending watch is holding work.
const workEvents: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "run.created",
  "run.updated",
  "provider-thread.updated",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  // Carries a pull request unlink made through `thread.metadata.update`.
  "thread.metadata-updated",
  "thread.archived",
  "thread.unarchived",
  "thread.settled",
  "thread.deleted",
]);

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by the calling thread until the script ends.
const WINDOWS_HOLD_SCRIPT = `$t = Add-Type -Name Power -Namespace T3 -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void]$t::SetThreadExecutionState([uint32]2147483649); [Console]::Out.WriteLine()`;

/**
 * Each command writes a line to stdout once it holds its inhibitor, holds it until it exits, and
 * exits on its own if the server dies.
 */
function inhibitorCommand(
  platform: NodeJS.Platform,
  serverPid: number,
  isWsl: boolean,
  env: NodeJS.ProcessEnv,
):
  | {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin: "ignore" | "pipe";
    }
  | undefined {
  // logind inside the WSL VM cannot block Windows sleep. Windows cannot wait on a Linux pid, so
  // the hold ends when its stdin pipe closes, which also happens if the server dies.
  if (isWsl) {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${WINDOWS_HOLD_SCRIPT}; [void][Console]::In.ReadToEnd()`,
      ],
      stdin: "pipe",
    };
  }
  switch (platform) {
    case "darwin":
      return {
        command: "sh",
        args: ["-c", 'echo && exec caffeinate -i -w "$0"', String(serverPid)],
        stdin: "ignore",
      };
    case "linux":
      return {
        command: "systemd-inhibit",
        args: [
          "--what=sleep",
          "--who=T3 Code",
          "--why=Agents are working",
          "--mode=block",
          // systemd-inhibit starts this only after logind grants the lock.
          // Not `tail --pid -f /dev/null`: uutils tail (Ubuntu 25.10+) inotify-watches /dev/null
          // and wakes on every write to it by any process.
          "sh",
          "-c",
          'echo && while kill -0 "$0" 2>/dev/null; do sleep 5; done',
          String(serverPid),
        ],
        stdin: "ignore",
      };
    case "win32":
      return {
        command: windowsPowerShellPath(env),
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `${WINDOWS_HOLD_SCRIPT}; Wait-Process -Id ${serverPid}`,
        ],
        stdin: "ignore",
      };
    default:
      return undefined;
  }
}

/**
 * Runs `hold` while `wanted` is true and for `grace` after it turns false; a true inside the
 * grace keeps the same hold. `hold` runs until interrupted.
 */
export const holdWhileWanted = <E, R>(
  wanted: Stream.Stream<boolean, E, R>,
  hold: Effect.Effect<void>,
  grace: Duration.Input = RELEASE_GRACE,
) =>
  wanted.pipe(
    Stream.changes,
    Stream.switchMap((on) =>
      on ? Stream.succeed(true) : Stream.fromEffect(Effect.as(Effect.sleep(grace), false)),
    ),
    Stream.changes,
    Stream.switchMap((on) => (on ? Stream.fromEffect(hold) : Stream.empty)),
    Stream.runDrain,
  );

// Reads, the event subscription and the inhibitor retry until they succeed; the cap keeps a
// host without an inhibitor (e.g. no logind) from retrying and warning constantly.
const backoff = Schedule.exponential("5 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(10))),
  ),
);
const retryWithBackoff =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(message, { cause })),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- background supervisor: reads, the event subscription and the inhibitor must come back; the capped backoff runs until the service's fiber is interrupted
      Effect.retry(backoff),
    );

class KeepAwakeInhibitorExited extends Schema.TaggedError<KeepAwakeInhibitorExited>()(
  "KeepAwakeInhibitorExited",
  { exitCode: Schema.Number, stderr: Schema.String },
) {
  override get message(): string {
    return `sleep inhibitor exited with code ${this.exitCode}${this.stderr ? `: ${this.stderr}` : ""}`;
  }
}

// Threads with background work `backgroundWorkHoldsCompletion` holds them for.
const pendingBackgroundWork = (sql: SqlClient.SqlClient) => sql`
        SELECT provider_thread.thread_id
        FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
        WHERE (CASE WHEN json_valid(provider_thread.payload_json)
               THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
               ELSE 0 END)
          -- Recovery skips deleted threads, so their pending tasks are never cleared.
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads AS owner
            WHERE owner.thread_id = provider_thread.thread_id AND owner.deleted_at IS NOT NULL
          )
          AND EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(provider_thread.payload_json)
              THEN provider_thread.payload_json ELSE '{}' END,
              '$.pendingBackgroundTasks'
            ) AS task
            WHERE json_extract(task.value, '$.awaited') = 1
              OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
          )
`;

// An active run, background work `backgroundWorkHoldsCompletion` holds a thread for, or a pull
// request watch with checks running (or unanswered after a push). One waiting on a person must not
// hold: it can stay open for days. Payload filters match their partial indexes; json_each throws on
// a payload that is not JSON, which would stop run detection too.
export const hasActiveWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly active: number }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        -- SQLite needs the index's own WHERE term to pick a partial index; the narrower IN does not count.
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status IN ('preparing', 'starting', 'running')
      )
      OR EXISTS (${pendingBackgroundWork(sql)})
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS thread
          INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
        WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
          AND (CASE WHEN json_valid(thread.payload_json)
               THEN json_type(thread.payload_json, '$.pullRequests[0]')
               END) IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM json_each(
              CASE WHEN json_valid(thread.payload_json) THEN thread.payload_json ELSE '{}' END,
              '$.pullRequests'
            ) AS link
            WHERE json_type(link.value, '$.watch') = 'object'
              AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
              AND IFNULL(json_extract(link.value, '$.watch.checksPending'), 1) = 1
          )
      )
    ) AS active
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.active === 1;
});

/**
 * Whether a provider CLI may be in use: a run, including one waiting on a person, or background
 * work. Unlike keep-awake, a pull request watch does not count.
 */
export const hasProviderWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly active: number }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      )
      OR EXISTS (${pendingBackgroundWork(sql)})
    ) AS active
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.active === 1;
});

/**
 * Threads a restart would cut off. A thread waiting on a person counts: its approval or question
 * ends with the process, and it does not continue by itself. A queued message counts because
 * recovery pauses the queue, unless it is paused already.
 */
export const restartBlockers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly threads: number; readonly needsInput: number }>`
    WITH blocked AS (
      SELECT run.thread_id
      FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
      WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND thread.deleted_at IS NULL
        AND (
          run.status != 'queued'
          OR (
            thread.archived_at IS NULL
            AND CASE WHEN json_valid(run.payload_json)
                THEN json_extract(run.payload_json, '$.queueHeld') END IS NOT 1
          )
        )
      UNION
      ${pendingBackgroundWork(sql)}
      UNION
      -- Not every provider lists a subagent that outlives its turn as background work.
      SELECT subagent.thread_id FROM orchestration_v2_projection_subagents AS subagent
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = subagent.thread_id
      WHERE subagent.origin = 'provider_native'
        AND subagent.status IN ('pending', 'running', 'waiting')
        AND thread.deleted_at IS NULL
    )
    SELECT
      COUNT(*) AS threads,
      COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
        WHERE request.status = 'pending'
          AND request.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
          AND (request.thread_id = blocked.thread_id OR request.thread_id IN (
            -- A Codex subagent asks in its own thread.
            SELECT child_thread_id FROM orchestration_v2_projection_subagents
            WHERE thread_id = blocked.thread_id AND origin = 'provider_native'
              AND status IN ('pending', 'running', 'waiting')
          ))
      ) OR EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_provider_threads AS provider_thread,
          json_each(
            CASE WHEN json_valid(provider_thread.payload_json)
            THEN provider_thread.payload_json ELSE '{}' END,
            '$.pendingBackgroundTasks'
          ) AS task
        WHERE provider_thread.thread_id = blocked.thread_id
          AND json_extract(task.value, '$.needsUserAction') = 1
      ) OR EXISTS (
        -- A run that asked for a secret stays running. The IN term must match the partial index.
        SELECT 1 FROM orchestration_v2_projection_turn_items AS secret
          INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
        JOIN orchestration_v2_projection_runs AS run ON run.run_id = secret.run_id
        WHERE secret.thread_id = blocked.thread_id
          AND secret.status IN ('pending', 'running', 'waiting')
          AND secret.type = 'secret_request' AND secret.status = 'waiting'
          AND run.status IN ('preparing', 'starting', 'running', 'waiting')
      )) AS "needsInput"
    FROM blocked
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0] ?? { threads: 0, needsInput: 0 };
});

/**
 * How many agents have work that goes on without a person. Providers do not record which part of an
 * agent a request holds up, so one with an open request counts until everything in it is quiet.
 */
export const workingThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const quietSince = DateTime.formatIso(DateTime.subtractDuration(now, QUIET_WITH_OPEN_REQUEST));
  const rows = yield* sql<{ readonly working: number }>`
    WITH RECURSIVE
    subagent AS MATERIALIZED (
      SELECT thread_id, child_thread_id FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
    ),
    -- Each active thread with every thread above it. A subagent writes, and can ask, in its own.
    active(thread_id, owner_id) AS (
      SELECT thread_id, thread_id FROM (
        SELECT run.thread_id FROM orchestration_v2_projection_runs AS run
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = run.thread_id
        -- The IN term must match the partial index.
        WHERE run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND run.status != 'waiting'
          -- A queued message starts once the last run's checkpoint is captured. Any other one
          -- without a live run waits for a person, a usage limit or a pull request.
          AND (run.status != 'queued' OR (
            thread.archived_at IS NULL
            AND CASE WHEN json_valid(run.payload_json)
                THEN json_extract(run.payload_json, '$.queueHeld') END IS NOT 1
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox
              WHERE thread_id = run.thread_id AND status IN ('pending', 'running')
                AND effect_type = 'checkpoint.capture'
            )
          ))
        UNION
        SELECT thread_id FROM subagent
        UNION
        SELECT child_thread_id FROM subagent WHERE child_thread_id IS NOT NULL
        UNION
        SELECT provider_thread.thread_id
        FROM orchestration_v2_projection_provider_threads AS provider_thread
          INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx,
          json_each(provider_thread.payload_json, '$.pendingBackgroundTasks') AS task
        WHERE CASE WHEN json_valid(provider_thread.payload_json)
          THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
          ELSE 0 END
          AND (json_extract(task.value, '$.awaited') = 1
            OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task'))
          AND json_extract(task.value, '$.needsUserAction') IS NOT 1
      )
      UNION
      SELECT active.thread_id, parent.thread_id
      FROM active JOIN orchestration_v2_projection_subagents AS parent
        ON parent.child_thread_id = active.owner_id AND parent.origin = 'provider_native'
    )
    SELECT COUNT(*) AS working FROM (
      SELECT owner.thread_id FROM active
      JOIN orchestration_v2_projection_threads AS owner ON owner.thread_id = active.owner_id
      JOIN orchestration_v2_projection_threads AS part
        ON part.thread_id IN (active.thread_id, active.owner_id)
      WHERE owner.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents
          WHERE child_thread_id = owner.thread_id AND origin = 'provider_native'
        )
      GROUP BY owner.thread_id
      HAVING MAX(part.updated_at) > ${quietSince} OR NOT MAX(
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = part.thread_id AND status = 'pending'
            AND kind NOT IN ('dynamic_tool_call', 'auth_refresh')
            -- An agent goes on after a question that is answered with a message.
            AND CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.responseCapability.type') END IS NOT 'message'
        ) OR EXISTS (
          -- A run that ended can leave its secret request open.
          SELECT 1 FROM orchestration_v2_projection_turn_items AS secret
            INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
          JOIN orchestration_v2_projection_runs AS run ON run.run_id = secret.run_id
          WHERE secret.thread_id = part.thread_id
            AND secret.status IN ('pending', 'running', 'waiting')
            AND secret.type = 'secret_request' AND secret.status = 'waiting'
            AND run.status IN ('preparing', 'starting', 'running', 'waiting')
        )
      )
    )
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.working ?? 0;
});

/** Whether this server has active work, read again on every event that can change it. */
export const activeWork = Effect.fn("KeepAwake.activeWork")(function* (
  check: typeof hasActiveWork,
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const sql = yield* SqlClient.SqlClient;
  const hasWork = check.pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    retryWithBackoff("keep-awake could not read active work"),
  );
  // Read the cursor before the snapshot so a run changing in between is replayed, not missed.
  return Stream.unwrap(
    events.latestApplicationSequence.pipe(
      retryWithBackoff("keep-awake could not read the event cursor"),
      Effect.map((afterSequence) =>
        Stream.concat(
          Stream.succeed(undefined),
          // Filter before the live buffer so streaming message updates are never queued or sized.
          events.streamProjectedApplicationEvents({
            afterSequence,
            filter: (stored) => "event" in stored && workEvents.has(stored.event.type),
            project: ({ sequence }) => ({ sequence }),
          }),
        ),
      ),
    ),
  ).pipe(
    Stream.mapEffect(() => hasWork),
    // A failed subscription resubscribes, which re-reads the cursor and the snapshot.
    Stream.tapCause((cause) => Effect.logWarning("keep-awake event stream failed", { cause })),
    Stream.retry(backoff),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const fileSystem = yield* FileSystem.FileSystem;
    // Services started by systemd lack WSL_DISTRO_NAME and WSL_INTEROP; the kernel release does not.
    const isWsl =
      platform === "linux" &&
      (yield* fileSystem.readFileString("/proc/sys/kernel/osrelease").pipe(
        Effect.map((release) => release.toLowerCase().includes("microsoft")),
        Effect.orElseSucceed(() => false),
      ));
    const command = inhibitorCommand(platform, process.pid, isWsl, yield* HostProcess.Environment);
    if (command === undefined) return;
    const settings = yield* Settings.ServerSettingsService;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const active = yield* activeWork(hasActiveWork);
    const enabled = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.map((value) => value.keepAwakeWhileAgentsWork),
          Effect.orElseSucceed(() => true),
        );
        return Stream.concat(
          Stream.succeed(current),
          Stream.map(changes, (value) => value.keepAwakeWhileAgentsWork),
        );
      }),
    );

    const holdSubprocess = Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(command.command, command.args, {
          detached: false,
          shell: false,
          stdin: command.stdin,
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const stderr = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.mkString,
        Effect.forkScoped,
      );
      const held = yield* Ref.make(false);
      yield* Effect.addFinalizer(() =>
        Effect.when(Effect.logInfo("keep-awake released sleep inhibitor"), Ref.get(held)),
      );
      yield* child.stdout.pipe(
        Stream.take(1),
        Stream.runForEach(() =>
          Ref.set(held, true).pipe(
            Effect.andThen(
              Effect.logInfo("keep-awake holding sleep inhibitor", { pid: Number(child.pid) }),
            ),
          ),
        ),
        Effect.forkScoped,
      );
      const exitCode = yield* child.exitCode;
      return yield* new KeepAwakeInhibitorExited({
        exitCode: Number(exitCode),
        stderr: (yield* Fiber.join(stderr)).trim(),
      });
    }).pipe(Effect.scoped);
    const holdOnce = Effect.gen(function* () {
      if (platform === "win32") {
        // Holds until interrupted on success; returns false when FFI is unavailable or rejected.
        yield* holdWindowsSleepInhibitorNative();
      }
      return yield* holdSubprocess;
    });
    const hold = holdOnce.pipe(
      retryWithBackoff("keep-awake sleep inhibitor stopped"),
      Effect.ignore,
    );

    yield* forkParked(
      holdWhileWanted(
        Stream.zipLatestWith(enabled, active, (on, busy) => on && busy),
        hold,
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("keep-awake stopped", { cause }))),
    );
  }),
);
