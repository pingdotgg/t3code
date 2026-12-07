import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  ToolCallPolicy,
  type ToolCallCheck,
  type ToolCallVerdict,
} from "@t3tools/provider-core/server/ToolCallPolicy";

const GUARDS_ENV = "T3CODE_PRE_TOOL_GUARDS";
// A JSON lines file each guard state change is appended to, for whoever watches the guards.
const EVENTS_ENV = "T3CODE_PRE_TOOL_GUARD_EVENTS";
// A guard answers from memory; a slower one is stuck, and a stuck guard must not stall every agent.
const CHECK_TIMEOUT = Duration.seconds(2);

const ALLOW: ToolCallVerdict = { allow: true };

/** A guard's refusal from its Claude Code PreToolUse output, or null when it lets the call run. */
export function guardDenial(output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  const specific = (output as { hookSpecificOutput?: unknown }).hookSpecificOutput;
  if (typeof specific === "object" && specific !== null) {
    const { permissionDecision, permissionDecisionReason } = specific as {
      permissionDecision?: unknown;
      permissionDecisionReason?: unknown;
    };
    if (permissionDecision === "deny") {
      return typeof permissionDecisionReason === "string" && permissionDecisionReason.trim() !== ""
        ? permissionDecisionReason.trim()
        : "A guard refused this tool call.";
    }
  }
  const { decision, reason } = output as { decision?: unknown; reason?: unknown };
  return decision === "block" && typeof reason === "string" && reason.trim() !== ""
    ? reason.trim()
    : null;
}

/** Guard commands as a colon separated list of absolute paths, like PATH, or null when one is not absolute. */
export function parseGuards(value: string): ReadonlyArray<string> | null {
  const commands = value.split(":").filter((entry) => entry.trim() !== "");
  return commands.every((entry) => entry.startsWith("/")) ? commands : null;
}

const requestLine = (id: number, input: ToolCallCheck): string =>
  `${JSON.stringify({ id, ...input })}\n`;

const eventLine = (at: string, change: GuardStateChange): string =>
  `${JSON.stringify({ at, ...change })}\n`;

const parseReply = (line: string): { id: number; output: unknown } | null => {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null) return null;
    const { id, output } = value as { id?: unknown; output?: unknown };
    return typeof id === "number" ? { id, output } : null;
  } catch {
    return null;
  }
};

/** The guard's output for one call; undefined when it gave none in time or failed. */
type GuardCheck = (input: ToolCallCheck) => Effect.Effect<unknown>;

/** A guard's health changed: it failed open, or answers again after failing. */
export interface GuardStateChange {
  readonly guard: string;
  readonly state: "failed" | "recovered";
  readonly provider: string;
  readonly why: string;
}

// What a waiting check gets when its guard process ended before answering.
const GUARD_GONE: unique symbol = Symbol("guard gone");

/**
 * One guard command kept running for the server's life, so a check costs a line written and a
 * line read instead of a process start. It reads one JSON request per line, `{id, ...input}`, and
 * answers each with one line, `{id, output}`, where output is its PreToolUse hook output or null.
 * A guard that exits is started again on the next check.
 */
const makeGuard = Effect.fn("ToolCallPolicy.makeGuard")(function* (
  command: string,
  report: (message: string) => Effect.Effect<void>,
  changed: (change: GuardStateChange) => Effect.Effect<void>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverScope = yield* Effect.scope;
  const waiting = new Map<number, Deferred.Deferred<unknown>>();
  let nextId = 1;
  type Running = { readonly requests: Queue.Queue<string>; readonly alive: Ref.Ref<boolean> };

  const settleAll = Effect.suspend(() => {
    const pending = [...waiting.values()];
    waiting.clear();
    return Effect.forEach(pending, (deferred) => Deferred.succeed(deferred, GUARD_GONE), {
      discard: true,
    });
  });

  const start = Effect.gen(function* () {
    const scope = yield* Scope.fork(serverScope, "sequential");
    const alive = yield* Ref.make(true);
    const requests = yield* Queue.unbounded<string>();
    const child = yield* spawner
      .spawn(ChildProcess.make(command, [], { forceKillAfter: "1 second" }))
      .pipe(Effect.provideService(Scope.Scope, scope));
    yield* Stream.fromQueue(requests).pipe(
      Stream.encodeText,
      Stream.run(child.stdin),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const reply = parseReply(line);
        if (reply === null)
          return report(`${command} wrote a line that is no reply: ${line.slice(0, 200)}`);
        const deferred = waiting.get(reply.id);
        waiting.delete(reply.id);
        return deferred === undefined ? Effect.void : Deferred.succeed(deferred, reply.output);
      }),
      Effect.ignore,
      Effect.andThen(Ref.set(alive, false)),
      Effect.andThen(settleAll),
      Effect.andThen(
        child.exitCode.pipe(
          Effect.match({
            onFailure: () => `${command} ended`,
            onSuccess: (code) => `${command} exited (${code})`,
          }),
          Effect.flatMap(report),
        ),
      ),
      // Watched from the server's scope, so closing this run's scope does not stop the watcher itself.
      Effect.andThen(Scope.close(scope, Exit.void)),
      Effect.forkIn(serverScope),
    );
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) => report(`${command}: ${text.trim().slice(0, 400)}`)),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    return { requests, alive } satisfies Running;
  });

  const current = yield* SynchronizedRef.make<Running | null>(null);
  const running = SynchronizedRef.modifyEffect(current, (existing) =>
    (existing === null ? Effect.succeed(false) : Ref.get(existing.alive)).pipe(
      Effect.flatMap((ok) =>
        ok && existing !== null
          ? Effect.succeed([existing, existing] as const)
          : start.pipe(Effect.map((next) => [next, next] as const)),
      ),
    ),
  );

  // Reported once per change of state, not on every call while a guard stays broken.
  let failing = false;
  const failedOpen = Effect.fn("ToolCallPolicy.guardFailedOpen")(function* (
    input: ToolCallCheck,
    why: string,
  ) {
    yield* report(`${command} ${why}`);
    if (failing) return undefined;
    failing = true;
    yield* changed({ guard: command, state: "failed", provider: input.provider, why });
    return undefined;
  });

  const check: GuardCheck = Effect.fn("ToolCallPolicy.guardCheck")(
    function* (input) {
      const guard = yield* running;
      const id = nextId++;
      const answer = yield* Deferred.make<unknown>();
      waiting.set(id, answer);
      yield* Queue.offer(guard.requests, requestLine(id, input));
      const output = yield* Deferred.await(answer).pipe(Effect.timeoutOption(CHECK_TIMEOUT));
      if (Option.isNone(output)) {
        waiting.delete(id);
        return yield* failedOpen(input, `gave no answer within ${Duration.format(CHECK_TIMEOUT)}`);
      }
      if (output.value === GUARD_GONE) return yield* failedOpen(input, "ended before answering");
      if (failing) {
        failing = false;
        yield* changed({
          guard: command,
          state: "recovered",
          provider: input.provider,
          why: "answers again",
        });
      }
      return output.value;
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          failedOpen(input, `could not run: ${String(Cause.squash(cause)).slice(0, 300)}`),
        ),
      ),
  );
  return check;
});

const make = Effect.gen(function* () {
  const value = yield* Config.String(GUARDS_ENV).pipe(Config.option);
  const commands = yield* Option.match(value, {
    onNone: () => Effect.succeed<ReadonlyArray<string>>([]),
    onSome: (raw) => {
      const parsed = parseGuards(raw);
      return parsed === null
        ? Effect.logError(
            `${GUARDS_ENV} must list absolute command paths separated by colons, no tool call guards run`,
          ).pipe(Effect.as<ReadonlyArray<string>>([]))
        : Effect.succeed(parsed);
    },
  });
  const report = (message: string) => Effect.logWarning("tool call guard problem", { message });
  const eventsFile = Option.getOrUndefined(yield* Config.String(EVENTS_ENV).pipe(Config.option));
  const fileSystem = yield* FileSystem.FileSystem;
  // A failed-open guard lets calls through unchecked; the events file is where its owner hears of it.
  const changed = Effect.fn("ToolCallPolicy.guardStateChanged")(function* (
    change: GuardStateChange,
  ) {
    yield* Effect.logError("tool call guard state changed", change);
    if (eventsFile === undefined) return;
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* fileSystem
      .writeFileString(eventsFile, eventLine(at, change), { flag: "a" })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError("tool call guard event not written", { eventsFile, cause }),
        ),
      );
  });
  const guards = yield* Effect.forEach(commands, (command) => makeGuard(command, report, changed));

  const check: ToolCallPolicy["Service"]["check"] = (input) =>
    guards.length === 0
      ? Effect.succeed(ALLOW)
      : Effect.gen(function* () {
          for (const guard of guards) {
            const reason = guardDenial(yield* guard(input));
            if (reason !== null) return { allow: false, reason } satisfies ToolCallVerdict;
          }
          return ALLOW;
        });

  return { check, enabled: guards.length > 0 } satisfies ToolCallPolicy["Service"];
});

export const layer = Layer.effect(ToolCallPolicy, make);
