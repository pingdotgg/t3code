import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const GUARDS_ENV = "T3CODE_PRE_TOOL_GUARDS";
// A guard answers from memory; a slower one is stuck, and a stuck guard must not stall every agent.
const CHECK_TIMEOUT = Duration.seconds(2);

/**
 * One tool call about to run, in Claude Code's PreToolUse hook input, for every provider:
 * `tool_name` uses Claude Code's names (Bash, Read, Edit, Write, WebFetch, mcp__<server>__<tool>).
 */
export interface ToolCallCheck {
  readonly thread_id: string;
  readonly provider: string;
  readonly session_id: string;
  readonly cwd: string | undefined;
  readonly tool_name: string;
  readonly tool_input: unknown;
  readonly transcript_path?: string | undefined;
  readonly [field: string]: unknown;
}

export type ToolCallVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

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

/**
 * One guard command kept running for the server's life, so a check costs a line written and a
 * line read instead of a process start. It reads one JSON request per line, `{id, ...input}`, and
 * answers each with one line, `{id, output}`, where output is its PreToolUse hook output or null.
 * A guard that exits is started again on the next check.
 */
const makeGuard = Effect.fnUntraced(function* (
  command: string,
  report: (message: string) => Effect.Effect<void>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverScope = yield* Effect.scope;
  const waiting = new Map<number, Deferred.Deferred<unknown>>();
  let nextId = 1;
  type Running = { readonly requests: Queue.Queue<string>; readonly alive: Ref.Ref<boolean> };

  const settleAll = Effect.suspend(() => {
    const pending = [...waiting.values()];
    waiting.clear();
    return Effect.forEach(pending, (deferred) => Deferred.succeed(deferred, undefined), {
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

  const check: GuardCheck = Effect.fn("ToolCallPolicy.guardCheck")(
    function* (input) {
      const guard = yield* running;
      const id = nextId++;
      const answer = yield* Deferred.make<unknown>();
      waiting.set(id, answer);
      yield* Queue.offer(guard.requests, requestLine(id, input));
      const output = yield* Deferred.await(answer).pipe(Effect.timeoutOption(CHECK_TIMEOUT));
      if (Option.isSome(output)) return output.value;
      waiting.delete(id);
      yield* report(`${command} gave no answer within ${Duration.format(CHECK_TIMEOUT)}`);
      return undefined;
    },
    Effect.catchCause((cause) =>
      report(`${command} could not run: ${String(Cause.squash(cause)).slice(0, 300)}`).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  return check;
});

export class ToolCallPolicy extends Context.Service<
  ToolCallPolicy,
  {
    /**
     * Runs every configured guard on a tool call before the provider runs it. A guard that
     * cannot answer lets the call through and is reported, so a broken guard never stops
     * every agent's work.
     */
    readonly check: (input: ToolCallCheck) => Effect.Effect<ToolCallVerdict>;
    readonly enabled: boolean;
  }
>()("t3/orchestration-v2/ToolCallPolicy") {}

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
  const guards = yield* Effect.forEach(commands, (command) => makeGuard(command, report));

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
