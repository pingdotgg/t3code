import * as NodeOS from "node:os";

import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { AGENT_THREAD_ENV } from "../../preview/PortScanner.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { classifyCommand, type CommandClass, runsToStart } from "./HeavyRunModel.ts";
import { MacProcesses, type MacProcessesShape, type ProcessInfo } from "./MacProcesses.ts";

const SCAN_INTERVAL = Duration.seconds(1);
/** A process first shows the command it was forked from, until it runs its own. */
const SETTLE_MS = 5_000;
const NOTICE_AFTER_MS = 20_000;
/** An agent whose tool call timed out starts the command again and keeps its turn. */
const KEEP_TURN_MS = 2 * 60_000;
/** How often waiting runs are checked for a stopped turn, and how long that lets them run. */
const STOPPED_TURN_CHECK_MS = 3_000;
const STOPPED_TURN_RELEASE_MS = 5_000;
const HELD_FILE = "held-runs.json";

const Held = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ pid: Schema.Int, startedAtMicros: Schema.Int })),
);
const encodeHeld = Schema.encodeEffect(Held);
const decodeHeld = Schema.decodeEffect(Held);

interface TrackedProcess extends ProcessInfo {
  readonly firstSeenAt: number;
  command: CommandClass | undefined;
}

interface HeavyRun {
  readonly id: string;
  readonly pid: number;
  readonly startedAtMicros: number;
  readonly parent: number;
  /**
   * The shells between the command and the one its tool call started, outermost first. They are
   * paused with it: a zsh subshell resumes a child it sees stopped.
   */
  readonly shells: ReadonlyArray<number>;
  /** Who started the outermost of `shells`. */
  readonly shellsParent: number;
  readonly label: string;
  readonly threadId: string | undefined;
  readonly queuedAt: number;
  runningSince: number | null;
  /** The paused processes, by pid, with when each started. */
  readonly paused: Map<number, number>;
  told: boolean;
  /** The stopped turn this run was let go for, and until when. */
  releasedFor: string | undefined;
  releasedUntil: number;
}

interface HeavyRunThreads {
  /** Tells a thread's running turn that its command waits; `runId` makes a repeat harmless. */
  readonly notify: (note: {
    readonly runId: string;
    readonly threadId: string;
    readonly text: string;
  }) => Effect.Effect<void>;
  /** The thread's latest turn, if it was stopped. */
  readonly stoppedTurn: (threadId: string) => Effect.Effect<string | undefined>;
}

const runId = (pid: number, info: ProcessInfo) => `${pid}:${info.startedAtMicros}`;

const make = Effect.fn("makeHeavyRunQueue")(function* (
  processes: MacProcessesShape,
  threads: HeavyRunThreads,
) {
  const { processes: agents } = yield* AgentScope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const heldFile = path.join(config.stateDir, HELD_FILE);
  const cores = NodeOS.availableParallelism();

  const table = new Map<number, TrackedProcess>();
  /** Other users' processes. */
  const unreadable = new Set<number>();
  const runs = new Map<string, HeavyRun>();
  const recentlyLeft = new Map<string, { readonly queuedAt: number; readonly leftAt: number }>();
  let lastStartedAt = 0;
  let stoppedTurnsCheckedAt = 0;

  const turnKey = (run: Pick<HeavyRun, "threadId" | "label">) => `${run.threadId}\0${run.label}`;

  const resume = (paused: ReadonlyMap<number, number>) => {
    for (const [pid, startedAtMicros] of paused) {
      // The pid may be another process by now.
      if (processes.info(pid)?.startedAtMicros === startedAtMicros) {
        processes.signal(pid, "SIGCONT");
      }
    }
  };

  /** What a server that dies leaves paused is resumed by the next one, from this file. */
  const saveHeld = Effect.suspend(() => {
    const held = [...runs.values()].flatMap((run) =>
      [...run.paused].map(([pid, startedAtMicros]) => ({ pid, startedAtMicros })),
    );
    return encodeHeld(held).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: heldFile, contents })),
      Effect.provide(context),
    );
  });

  const resumeLeftovers = fs.readFileString(heldFile).pipe(
    Effect.flatMap(decodeHeld),
    Effect.flatMap((held) =>
      Effect.sync(() =>
        resume(new Map(held.map(({ pid, startedAtMicros }) => [pid, startedAtMicros]))),
      ),
    ),
    Effect.andThen(fs.remove(heldFile)),
    Effect.ignore,
  );

  const scan = (now: number) => {
    const pids = processes.pids();
    if (pids === undefined) return false;
    const live = new Set(pids);
    for (const pid of table.keys()) if (!live.has(pid)) table.delete(pid);
    for (const pid of unreadable) if (!live.has(pid)) unreadable.delete(pid);
    for (const pid of live) {
      if (table.has(pid) || unreadable.has(pid)) continue;
      const info = processes.info(pid);
      if (info === undefined) unreadable.add(pid);
      else table.set(pid, { ...info, firstSeenAt: now, command: undefined });
    }
    return true;
  };

  const commandOf = (pid: number, entry: TrackedProcess, now: number): CommandClass => {
    const known = entry.command;
    if (
      known !== undefined &&
      (known.kind !== "other" || (!known.replaceable && now - entry.firstSeenAt > SETTLE_MS))
    ) {
      return known;
    }
    entry.command = classifyCommand(processes.launch(pid, AGENT_THREAD_ENV)?.args ?? []);
    return entry.command;
  };

  const childrenByParent = () => {
    const children = new Map<number, number[]>();
    for (const [pid, { ppid }] of table) {
      const siblings = children.get(ppid);
      if (siblings === undefined) children.set(ppid, [pid]);
      else siblings.push(pid);
    }
    return children;
  };

  const treeOf = (pid: number, children: ReadonlyMap<number, ReadonlyArray<number>>) => {
    const tree = [pid];
    for (const member of tree) tree.push(...(children.get(member) ?? []));
    return tree;
  };

  const shellsAround = (pid: number) => {
    const isShell = (entry: TrackedProcess | undefined) =>
      entry?.command?.kind === "other" && entry.command.replaceable;
    const shells: number[] = [];
    let parent = table.get(pid)!.ppid;
    for (
      let shell = table.get(parent);
      shell !== undefined && isShell(shell) && isShell(table.get(shell.ppid));
      shell = table.get(parent)
    ) {
      shells.unshift(parent);
      parent = shell.ppid;
    }
    return { shells, shellsParent: parent };
  };

  /** Adds each heavy command under an agent. What it starts itself belongs to it. */
  const findRuns = (children: ReadonlyMap<number, ReadonlyArray<number>>, now: number) => {
    for (const [root, agent] of agents?.roots ?? []) {
      const info = table.get(root);
      // A reused pid is not the agent.
      if (info === undefined || info.startedAtMicros / 1000 > agent.registeredAt) continue;
      const open = [...(children.get(root) ?? [])];
      for (const pid of open) {
        const entry = table.get(pid)!;
        const id = runId(pid, entry);
        if (runs.has(id)) continue;
        const command = commandOf(pid, entry, now);
        if (command.kind === "other") open.push(...(children.get(pid) ?? []));
        if (command.kind !== "heavy") continue;
        const run = {
          id,
          pid,
          startedAtMicros: entry.startedAtMicros,
          parent: entry.ppid,
          ...shellsAround(pid),
          label: command.label,
          threadId: agent.threadId ?? processes.launch(pid, AGENT_THREAD_ENV)?.value,
        };
        runs.set(id, {
          ...run,
          queuedAt: recentlyLeft.get(turnKey(run))?.queuedAt ?? now,
          runningSince: null,
          paused: new Map(),
          told: false,
          releasedFor: undefined,
          releasedUntil: 0,
        });
        recentlyLeft.delete(turnKey(run));
      }
    }
  };

  const start = Effect.fnUntraced(function* (run: HeavyRun, now: number) {
    run.runningSince = now;
    lastStartedAt = now;
    if (run.paused.size === 0) return;
    resume(run.paused);
    run.paused.clear();
    yield* Effect.logInfo("Heavy run started after waiting", {
      command: run.label,
      threadId: run.threadId,
      waitedMs: now - run.queuedAt,
    });
  });

  const leave = Effect.fnUntraced(function* (now: number) {
    for (const [key, { leftAt }] of recentlyLeft) {
      if (now - leftAt > KEEP_TURN_MS) recentlyLeft.delete(key);
    }
    for (const run of runs.values()) {
      const waiting = run.runningSince === null;
      const info = processes.info(run.pid);
      if (info?.startedAtMicros !== run.startedAtMicros) {
        runs.delete(run.id);
        // A killed process stays listed until its parent collects it.
        table.delete(run.pid);
        // Killing the command leaves what it had started paused.
        resume(run.paused);
        if (waiting) recentlyLeft.set(turnKey(run), { queuedAt: run.queuedAt, leftAt: now });
      } else if (
        waiting &&
        (info.ppid !== run.parent ||
          (run.shells[0] !== undefined && processes.info(run.shells[0])?.ppid !== run.shellsParent))
      ) {
        // Its shell gave up on it, and the signal that ends it only arrives once it runs.
        yield* start(run, now);
      }
    }
  });

  const pause = Effect.fnUntraced(function* (
    run: HeavyRun,
    children: ReadonlyMap<number, ReadonlyArray<number>>,
  ) {
    // Parents first: they cannot start more, or resume a child, while the rest is paused.
    const members = [...run.shells, ...treeOf(run.pid, children)];
    const added = members.filter((pid) => !run.paused.has(pid) && table.has(pid));
    if (added.length > 0) {
      if (run.paused.size === 0) {
        yield* Effect.logInfo("Heavy run waits for its turn", {
          command: run.label,
          threadId: run.threadId,
        });
      }
      for (const pid of added) run.paused.set(pid, table.get(pid)!.startedAtMicros);
      // Saved first, so there is never a paused process no server knows about.
      yield* saveHeld.pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            for (const pid of added) run.paused.delete(pid);
          }),
        ),
      );
    }
    for (const pid of members) {
      const info = processes.info(pid);
      // Something else may have resumed it, or the pid may be another process by now.
      if (info !== undefined && !info.stopped && info.startedAtMicros === run.paused.get(pid)) {
        processes.signal(pid, "SIGSTOP");
      }
    }
  });

  /**
   * Stopping a turn signals its commands, but a paused process only gets the signal once it runs
   * again. So its waiting commands are let go for a moment; one that survives waits again.
   */
  const releaseStopped = Effect.fnUntraced(function* (waiting: Iterable<HeavyRun>, now: number) {
    if (now - stoppedTurnsCheckedAt < STOPPED_TURN_CHECK_MS) return;
    stoppedTurnsCheckedAt = now;
    const byThread = Map.groupBy(waiting, (run) => run.threadId);
    for (const [threadId, held] of byThread) {
      if (threadId === undefined) continue;
      const turn = yield* threads
        .stoppedTurn(threadId)
        .pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.undefined }));
      if (turn === undefined) continue;
      for (const run of held) {
        if (run.releasedFor === turn) continue;
        run.releasedFor = turn;
        run.releasedUntil = now + STOPPED_TURN_RELEASE_MS;
        resume(run.paused);
        run.paused.clear();
      }
    }
  });

  const tell = Effect.fnUntraced(function* (run: HeavyRun) {
    if (run.threadId === undefined) return;
    const running = [...runs.values()].filter((other) => other.runningSince !== null);
    yield* threads.notify({
      runId: run.id,
      threadId: run.threadId,
      text: `The Hub paused \`${run.label}\` so this machine does not run out of memory: ${
        running.length === 0
          ? "too little memory is free"
          : `${running.map((other) => `\`${other.label}\``).join(", ")} ${running.length === 1 ? "is" : "are"} running first`
      }. It continues by itself when its turn comes. Don't start it again or run it another way. If your tool call times out, run it in the background and check on it later.`,
    });
  });

  const tick = Effect.fnUntraced(function* () {
    if ((agents?.roots.size ?? 0) === 0 && runs.size === 0) return;
    const now = yield* Clock.currentTimeMillis;
    if (!scan(now)) return;
    yield* leave(now);
    const children = childrenByParent();
    findRuns(children, now);
    const waiting = [...runs.values()].filter((run) => run.runningSince === null);
    if (waiting.length === 0) return;
    const memory = processes.memory();
    const starting = new Set(
      memory === undefined
        ? waiting.map((run) => run.id)
        : runsToStart({
            now,
            cores,
            memory,
            lastStartedAt,
            runs: [...runs.values()].map((run) => ({
              id: run.id,
              runningSince: run.runningSince,
              queuedAt: run.queuedAt,
              memoryBytes:
                run.runningSince === null
                  ? 0
                  : treeOf(run.pid, children).reduce(
                      (sum, pid) => sum + processes.footprintBytes(pid),
                      0,
                    ),
            })),
          }),
    );
    const releases = waiting.some((run) => starting.has(run.id) && run.paused.size > 0);
    for (const run of waiting) if (starting.has(run.id)) yield* start(run, now);
    const held = waiting.filter((run) => !starting.has(run.id));
    yield* releaseStopped(held, now);
    for (const run of held) {
      if (now < run.releasedUntil) continue;
      yield* pause(run, children);
      if (!run.told && now - run.queuedAt >= NOTICE_AFTER_MS) {
        run.told = true;
        // Not waited for: a slow thread must not hold up the next scan.
        yield* Effect.forkChild(tell(run));
      }
    }
    if (releases) yield* saveHeld;
  });

  const releaseAll = Effect.suspend(() => {
    for (const run of runs.values()) resume(run.paused);
    runs.clear();
    table.clear();
    unreadable.clear();
    return fs.remove(heldFile).pipe(Effect.ignore);
  });

  return {
    resumeLeftovers,
    run: tick().pipe(
      Effect.catchCause((cause) => Effect.logWarning("Heavy run queue scan failed", { cause })),
      Effect.repeat(Schedule.spaced(SCAN_INTERVAL)),
      Effect.ensuring(releaseAll),
    ),
  };
});

/**
 * Lets the tests, checks, builds and installs that agents start run a few at a time, across every
 * thread. A command over the limit is paused right after it starts and continues in its turn, so
 * no agent has to know about the queue. Terminals and other apps are never touched.
 *
 * macOS only: the other platforms have no `AgentScope.processes`.
 */
export const layerWithThreads = <R>(makeThreads: Effect.Effect<HeavyRunThreads, never, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { processes: agents } = yield* AgentScope;
      if (agents === undefined) return;
      const processes = yield* yield* MacProcesses;
      if (processes === undefined) return;
      const settings = yield* ServerSettingsService;
      const queue = yield* make(processes, yield* makeThreads);
      const enabled = Stream.unwrap(
        Effect.gen(function* () {
          const changes = yield* settings.subscribeChanges;
          const current = yield* settings.getSettings.pipe(
            Effect.map((value) => value.heavyRunQueueEnabled),
            Effect.orElseSucceed(() => false),
          );
          return Stream.concat(
            Stream.succeed(current),
            Stream.map(changes, (value) => value.heavyRunQueueEnabled),
          );
        }),
      ).pipe(Stream.changes);
      yield* forkParked(
        queue.resumeLeftovers.pipe(
          Effect.andThen(
            enabled.pipe(
              Stream.switchMap((on) => (on ? Stream.fromEffectDrain(queue.run) : Stream.empty)),
              Stream.runDrain,
            ),
          ),
          Effect.catchCause((cause) => Effect.logWarning("Heavy run queue stopped", { cause })),
        ),
      );
    }),
  );

const hubThreads = Effect.map(
  ThreadManagement.ThreadManagementService,
  (threads): HeavyRunThreads => ({
    notify: Effect.fn("HeavyRunQueue.notify")(
      function* (note) {
        const threadId = ThreadId.make(note.threadId);
        const shell = yield* threads.getThreadShell(threadId);
        // Only a turn that waits on the command has a use for this; it is not worth starting one.
        if (shell === null || shell.activeRunId === null) return;
        const { providerSessions } = yield* threads.getThreadRecords(threadId, [
          "providerSessions",
        ]);
        const turns = providerSessions.at(-1)?.capabilities.turns;
        // Elsewhere the message would cancel the very command it is about.
        if (
          turns?.supportsActiveSteering !== true ||
          turns.activeSteeringInterruptsTools === true
        ) {
          return;
        }
        yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`heavy-run-queue:${note.runId}`),
          threadId,
          messageId: MessageId.make(`heavy-run-queue:${note.runId}`),
          text: note.text,
          attachments: [],
          mode: "steer",
          createdBy: "system",
          creationSource: "server",
        });
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not tell a thread that its command waits", { cause }),
      ),
    ),
    stoppedTurn: Effect.fn("HeavyRunQueue.stoppedTurn")(
      function* (threadId) {
        const shell = yield* threads.getThreadShell(ThreadId.make(threadId));
        if (shell === null || shell.latestRunId === null) return undefined;
        const stopped =
          shell.latestRunStopRequested === true ||
          shell.status === "interrupted" ||
          shell.status === "cancelled";
        return stopped ? shell.latestRunId : undefined;
      },
      Effect.catchCause(() => Effect.undefined),
    ),
  }),
);

export const layer = layerWithThreads(hubThreads);
