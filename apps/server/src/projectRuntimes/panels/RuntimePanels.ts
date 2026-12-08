import {
  RuntimeMissingError,
  RuntimePanelError,
  type ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ProjectRuntimePanel,
  type RuntimePanelActionInput,
  type RuntimePanelActionResult,
  type RuntimePanelCounts,
  type RuntimePanelResult,
  type RuntimePanelSubscriptionInput,
  type RuntimePanelUpdate,
  type ThreadId,
} from "@t3tools/contracts";
import {
  expandProjectRuntimeArgs,
  panelUsesThreadId,
  projectRuntimePlaceholderValues,
  type ProjectRuntimePlaceholder,
} from "@t3tools/shared/projectRuntimes";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import {
  ProcessOutputLimitError,
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  type ProcessRunOutput,
} from "../../processRunner.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import {
  buildRuntimeExec,
  isRuntimeCwdMissing,
  isRuntimeFailureExit,
  runtimeDiagnostics,
} from "../runtimeExec.ts";
import { RuntimeService } from "../RuntimeService.ts";
import { decodeT3PanelV1 } from "./t3Panel.ts";

const DEFAULT_REFRESH_SECONDS = 5;
const PANEL_TIMEOUT_SECONDS = 10;
const PANEL_MAX_OUTPUT_BYTES = 262_144;
const ACTION_TIMEOUT_SECONDS = 30;
const ACTION_MAX_OUTPUT_BYTES = 65_536;

export class RuntimePanels extends Context.Service<
  RuntimePanels,
  {
    readonly stream: (
      input: RuntimePanelSubscriptionInput,
    ) => Stream.Stream<RuntimePanelUpdate, RuntimePanelError>;
    /** Shares the panel's poller with `stream`, and sends only a new count. */
    readonly streamCounts: (
      input: RuntimePanelSubscriptionInput,
    ) => Stream.Stream<RuntimePanelCounts, RuntimePanelError>;
    readonly runAction: (
      input: RuntimePanelActionInput,
    ) => Effect.Effect<RuntimePanelActionResult, RuntimePanelError>;
  }
>()("t3/projectRuntimes/panels/RuntimePanels") {}

interface PanelTarget {
  readonly runtimeId: ProjectRuntimeId;
  readonly runtime: ProjectRuntimeConfig;
  readonly panel: ProjectRuntimePanel;
  readonly workspaceRoot: string;
}

interface PollInput {
  readonly projectId: ProjectId;
  readonly runtimeId: ProjectRuntimeId;
  readonly panelId: string;
  readonly threadId?: ThreadId | undefined;
}

type CommandOutcome =
  | { readonly _tag: "Ok"; readonly stdout: string }
  | {
      readonly _tag: "Failed";
      /** What a row action reports: the tool's own words. */
      readonly message: string;
      /** What a panel reports: the same, with the exit code. */
      readonly panelMessage: string;
      readonly exitCode: number | null;
    };

type PanelOutcome =
  | { readonly _tag: "Ok"; readonly result: RuntimePanelResult }
  | { readonly _tag: "Failed"; readonly message: string };

interface CacheEntry {
  readonly update: RuntimePanelUpdate;
  readonly fingerprint: string;
  readonly projectId: ProjectId;
  readonly runtimeId: ProjectRuntimeId;
  readonly panelId: string;
}

interface Poller {
  readonly fiber: Fiber.Fiber<never, never>;
  readonly wake: Queue.Queue<void>;
  count: number;
}

const failedOutcome = (
  message: string,
  exitCode: number | null = null,
  panelMessage = message,
): CommandOutcome => ({ _tag: "Failed", message, panelMessage, exitCode });

const pollInputOf = (input: PollInput, panel: ProjectRuntimePanel): PollInput => ({
  projectId: input.projectId,
  runtimeId: input.runtimeId,
  panelId: input.panelId,
  ...(panelUsesThreadId(panel) && input.threadId !== undefined ? { threadId: input.threadId } : {}),
});

const countPanelRows = (result: RuntimePanelResult): RuntimePanelCounts => {
  const rows = result.sections.flatMap((section) => section.rows);
  return {
    running: rows.filter((row) => row.state === "running").length,
    queued: rows.filter((row) => row.state === "queued").length,
  };
};

const keyOf = (input: PollInput) =>
  JSON.stringify([input.runtimeId, input.projectId, input.panelId, input.threadId ?? null]);

const encodeFingerprint = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isProcessSpawnError = Schema.is(ProcessSpawnError);
const isProcessTimeoutError = Schema.is(ProcessTimeoutError);
const isProcessOutputLimitError = Schema.is(ProcessOutputLimitError);

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const resolver = yield* ProjectRuntimeResolver;
  const runtimes = yield* RuntimeService;
  const projects = yield* ProjectStoreV2;
  const projection = yield* ProjectionStoreV2;

  const panelsScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<{ readonly key: string; readonly update: RuntimePanelUpdate }>(),
    PubSub.shutdown,
  );
  const lock = Semaphore.makeUnsafe(1);
  const pollers = new Map<string, Poller>();
  const cache = new Map<string, CacheEntry>();

  const resolveTarget = Effect.fn("RuntimePanels.resolveTarget")(function* (input: {
    readonly projectId: ProjectId;
    readonly runtimeId: ProjectRuntimeId;
    readonly panelId: string;
  }) {
    const row = Option.getOrUndefined(yield* projects.get(input.projectId).pipe(Effect.orDie));
    if (row === undefined) {
      return yield* new RuntimePanelError({
        reason: "unknown-runtime",
        message: "This project no longer exists.",
      });
    }
    const resolution = yield* resolver.resolve({
      projectId: input.projectId,
      workspaceRoot: row.workspaceRoot,
    });
    if (resolution.kind === "missing") {
      return yield* new RuntimePanelError({
        reason: "unknown-runtime",
        message: new RuntimeMissingError({
          projectId: input.projectId,
          runtimeId: resolution.runtimeId,
        }).message,
      });
    }
    if (resolution.kind === "host" || resolution.runtimeId !== input.runtimeId) {
      return yield* new RuntimePanelError({
        reason: "runtime-mismatch",
        message: "This project does not run in that runtime.",
      });
    }
    const panel = resolution.runtime.panels?.find((candidate) => candidate.id === input.panelId);
    if (panel === undefined) {
      for (const [key, entry] of cache) {
        if (
          entry.projectId === input.projectId &&
          entry.runtimeId === input.runtimeId &&
          entry.panelId === input.panelId
        ) {
          cache.delete(key);
        }
      }
      return yield* new RuntimePanelError({
        reason: "unknown-panel",
        message: `The runtime has no panel named ${input.panelId}.`,
      });
    }
    return {
      runtimeId: resolution.runtimeId,
      runtime: resolution.runtime,
      panel,
      workspaceRoot: row.workspaceRoot,
    } satisfies PanelTarget;
  });

  const worktreePathOf = (threadId: ThreadId | undefined) =>
    threadId === undefined
      ? Effect.succeed<string | null>(null)
      : projection.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell?.worktreePath ?? null),
          Effect.orElseSucceed(() => null),
        );

  const interpretOutput = Effect.fn("RuntimePanels.interpretOutput")(function* (input: {
    readonly projectId: ProjectId;
    readonly runtime: ProjectRuntimeConfig;
    readonly runIn: "host" | "runtime";
    readonly output: ProcessRunOutput;
    readonly timeoutSeconds: number;
  }) {
    const { output } = input;
    if (output.timedOut) return failedOutcome(`Timed out after ${input.timeoutSeconds} s`);
    const stderr =
      input.runIn === "runtime"
        ? (runtimeDiagnostics(output.stderr).diagnostics ?? "")
        : output.stderr;
    if (input.runIn === "runtime") {
      if (isRuntimeFailureExit(input.runtime, output.code)) {
        const unavailable = yield* runtimes
          .reportExecExit({ projectId: input.projectId, code: output.code, stderr: output.stderr })
          .pipe(
            Effect.as(undefined),
            Effect.catch((error) => Effect.succeed(error.message)),
          );
        if (unavailable !== undefined) return failedOutcome(unavailable, output.code);
      }
      if (isRuntimeCwdMissing(output.stderr)) {
        return failedOutcome("The project folder is not available in the runtime", output.code);
      }
    }
    if (output.code === 0) return { _tag: "Ok", stdout: output.stdout } as const;
    if (output.code === null) return failedOutcome("The command was terminated");
    const line = firstLine(stderr);
    return line === undefined
      ? failedOutcome(`exited with code ${output.code}`, output.code)
      : failedOutcome(line, output.code, `${line} (exit ${output.code})`);
  });

  const execute = Effect.fn("RuntimePanels.execute")(function* (input: {
    readonly projectId: ProjectId;
    readonly target: PanelTarget;
    readonly spec: { readonly args: ReadonlyArray<string>; readonly runIn: "host" | "runtime" };
    readonly values: Partial<Record<ProjectRuntimePlaceholder, string>>;
    readonly worktreePath: string | null;
    readonly timeoutSeconds: number;
    readonly maxOutputBytes: number;
    readonly outputMode: "error" | "truncate";
  }) {
    const { target, spec } = input;
    const hostCwd = input.worktreePath ?? target.workspaceRoot;
    const expanded = expandProjectRuntimeArgs(spec.args, {
      runtimeId: target.runtimeId,
      ...input.values,
      ...projectRuntimePlaceholderValues(
        target.workspaceRoot,
        spec.runIn === "runtime" ? target.runtime.pathMap : undefined,
        hostCwd,
      ),
    });
    if (expanded._tag === "Missing") {
      return failedOutcome(
        `Missing value for ${expanded.placeholders.map((name) => `{${name}}`).join(", ")}`,
      );
    }
    const [command, ...args] = expanded.args;
    if (command === undefined) return failedOutcome("The command is empty");

    let spawned: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin: string | undefined;
    } = { command, args, stdin: undefined };
    if (spec.runIn === "runtime") {
      if ((yield* runtimes.runState(target.runtimeId, target.workspaceRoot)) !== "running") {
        return failedOutcome("Runtime is stopped");
      }
      const exec = yield* Effect.try({
        try: () =>
          buildRuntimeExec({
            runtime: target.runtime,
            projectRoot: target.workspaceRoot,
            cwd: hostCwd,
            command,
            args,
            env: {},
            tty: false,
          }),
        catch: () => failedOutcome("The runtime command could not be built"),
      }).pipe(Effect.result);
      if (exec._tag === "Failure") return exec.failure;
      spawned = {
        command: exec.success.command,
        args: exec.success.args,
        stdin: exec.success.stdinPreamble,
      };
    }

    const outcome = yield* runner
      .run({
        command: spawned.command,
        args: spawned.args,
        ...(spec.runIn === "host" ? { cwd: target.workspaceRoot } : {}),
        ...(spawned.stdin === undefined ? {} : { stdin: spawned.stdin }),
        timeout: Duration.seconds(input.timeoutSeconds),
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: input.maxOutputBytes,
        outputMode: input.outputMode,
      })
      .pipe(Effect.result);
    if (outcome._tag === "Success") {
      return yield* interpretOutput({
        projectId: input.projectId,
        runtime: target.runtime,
        runIn: spec.runIn,
        output: outcome.success,
        timeoutSeconds: input.timeoutSeconds,
      });
    }
    const error = outcome.failure;
    if (isProcessSpawnError(error)) return failedOutcome(`${spawned.command}: not found`);
    if (isProcessTimeoutError(error)) {
      return failedOutcome(`Timed out after ${input.timeoutSeconds} s`);
    }
    if (isProcessOutputLimitError(error)) return failedOutcome("Panel output too large");
    return failedOutcome(error.message);
  });

  const runPanel = Effect.fn("RuntimePanels.runPanel")(function* (
    input: PollInput,
    target: PanelTarget,
  ) {
    const threadId = panelUsesThreadId(target.panel) ? input.threadId : undefined;
    const outcome = yield* execute({
      projectId: input.projectId,
      target,
      spec: target.panel,
      values: threadId === undefined ? {} : { threadId },
      worktreePath: yield* worktreePathOf(threadId),
      timeoutSeconds: PANEL_TIMEOUT_SECONDS,
      maxOutputBytes: PANEL_MAX_OUTPUT_BYTES,
      outputMode: "error",
    });
    if (outcome._tag === "Failed") {
      return { _tag: "Failed", message: outcome.panelMessage } satisfies PanelOutcome;
    }
    const decoded = decodeT3PanelV1(outcome.stdout);
    return decoded._tag === "Ok"
      ? ({ _tag: "Ok", result: decoded.result } satisfies PanelOutcome)
      : ({ _tag: "Failed", message: decoded.message } satisfies PanelOutcome);
  });

  const record = Effect.fn("RuntimePanels.record")(function* (
    key: string,
    input: PollInput,
    outcome: PanelOutcome,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const previous = cache.get(key);
    const update: RuntimePanelUpdate =
      outcome._tag === "Ok"
        ? {
            panelId: input.panelId,
            result: outcome.result,
            resultAt: now,
            error: null,
            errorAt: null,
          }
        : {
            panelId: input.panelId,
            result: previous?.update.result ?? null,
            resultAt: previous?.update.resultAt ?? null,
            error: outcome.message,
            errorAt: now,
          };
    const fingerprint = encodeFingerprint([update.result, update.error]);
    cache.set(key, {
      update,
      fingerprint,
      projectId: input.projectId,
      runtimeId: input.runtimeId,
      panelId: input.panelId,
    });
    if (previous?.fingerprint !== fingerprint) yield* PubSub.publish(changes, { key, update });
  });

  /** Runs the panel once and returns the seconds to wait before the next run. */
  const refresh = Effect.fn("RuntimePanels.refresh")(function* (key: string, input: PollInput) {
    const resolved = yield* resolveTarget(input).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      yield* record(key, input, { _tag: "Failed", message: resolved.failure.message });
      return DEFAULT_REFRESH_SECONDS;
    }
    yield* record(key, input, yield* runPanel(input, resolved.success));
    return resolved.success.panel.refreshSeconds ?? DEFAULT_REFRESH_SECONDS;
  });

  const pollLoop = Effect.fn("RuntimePanels.pollLoop")(function* (
    key: string,
    input: PollInput,
    wake: Queue.Queue<void>,
  ) {
    while (true) {
      const seconds = yield* refresh(key, input).pipe(
        Effect.catchDefect((defect) =>
          Effect.logWarning("Runtime panel refresh failed", { defect }).pipe(
            Effect.as(DEFAULT_REFRESH_SECONDS),
          ),
        ),
      );
      yield* Effect.race(Effect.sleep(Duration.seconds(seconds)), Queue.take(wake));
    }
  });

  const retain = (key: string, input: PollInput) =>
    lock.withPermit(
      Effect.gen(function* () {
        const existing = pollers.get(key);
        if (existing !== undefined) {
          existing.count += 1;
          return;
        }
        const wake = yield* Queue.sliding<void>(1);
        const fiber = yield* pollLoop(key, input, wake).pipe(Effect.forkIn(panelsScope));
        pollers.set(key, { fiber, wake, count: 1 });
      }),
    );

  const release = (key: string) =>
    lock.withPermit(
      Effect.gen(function* () {
        const existing = pollers.get(key);
        if (existing === undefined) return;
        if (existing.count > 1) {
          existing.count -= 1;
          return;
        }
        pollers.delete(key);
        yield* Fiber.interrupt(existing.fiber);
      }),
    );

  const stream: RuntimePanels["Service"]["stream"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const pollInput = pollInputOf(input, target.panel);
        const key = keyOf(pollInput);
        // Subscribed before the cache is read, so a publish in between is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        yield* Effect.acquireRelease(retain(key, pollInput), () => release(key));
        const cached = cache.get(key);
        return Stream.concat(
          Stream.fromIterable(cached === undefined ? [] : [cached.update]),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.key === key),
            Stream.map((change) => change.update),
          ),
        );
      }),
    );

  const runAction: RuntimePanels["Service"]["runAction"] = Effect.fn("RuntimePanels.runAction")(
    function* (input) {
      const target = yield* resolveTarget(input);
      const action = target.panel.actions?.[input.actionId];
      if (action === undefined) {
        return yield* new RuntimePanelError({
          reason: "unknown-action",
          message: `The panel has no action named ${input.actionId}.`,
        });
      }
      const pollInput = pollInputOf(input, target.panel);
      const key = keyOf(pollInput);
      const row = cache
        .get(key)
        ?.update.result?.sections.find((section) => section.id === input.sectionId)
        ?.rows.find((candidate) => candidate.id === input.rowId);
      if (row === undefined) {
        return yield* new RuntimePanelError({
          reason: "row-not-found",
          message: "That row is no longer in the panel.",
        });
      }
      if (row.actions?.includes(input.actionId) !== true) {
        return yield* new RuntimePanelError({
          reason: "unknown-action",
          message: `That row does not offer ${input.actionId}.`,
        });
      }
      const outcome = yield* execute({
        projectId: input.projectId,
        target,
        spec: action,
        values: {
          rowId: row.id,
          rowLabel: row.label,
          sectionId: input.sectionId,
          ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        },
        worktreePath: yield* worktreePathOf(input.threadId),
        timeoutSeconds: ACTION_TIMEOUT_SECONDS,
        maxOutputBytes: ACTION_MAX_OUTPUT_BYTES,
        outputMode: "truncate",
      });
      const poller = pollers.get(key);
      if (poller !== undefined) {
        yield* Queue.offer(poller.wake, undefined);
      } else {
        yield* refresh(key, pollInput);
      }
      return outcome._tag === "Ok"
        ? ({ _tag: "Succeeded" } as const)
        : ({ _tag: "Failed", message: outcome.message, exitCode: outcome.exitCode } as const);
    },
  );

  const streamCounts: RuntimePanels["Service"]["streamCounts"] = (input) =>
    stream(input).pipe(
      Stream.filter((update) => update.result !== null),
      Stream.map((update) => countPanelRows(update.result!)),
      Stream.changesWith(
        (previous, next) => previous.running === next.running && previous.queued === next.queued,
      ),
    );

  return RuntimePanels.of({ stream, streamCounts, runAction });
});

export const layer = Layer.effect(RuntimePanels, make);
