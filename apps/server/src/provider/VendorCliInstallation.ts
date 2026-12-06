import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import {
  type VendorCliInstallDriver,
  vendorCliBinary,
  vendorCliInstallCommand,
} from "@t3tools/shared/vendorCliInstall";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class VendorCliInstallationError extends Schema.TaggedError<VendorCliInstallationError>()(
  "VendorCliInstallationError",
  {
    driver: Schema.String,
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

/** The CLI a finished install left on PATH. */
export interface VendorCliExecutable {
  readonly executablePath: string;
  readonly version: string | null;
}

/** Another installer that takes over when the vendor script fails, as Antigravity's managed runtime does. */
export interface VendorCliFallback {
  readonly start: Effect.Effect<ProviderInstallState, { readonly detail: string }>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly cancel: (operationId: string) => Effect.Effect<unknown, { readonly detail: string }>;
}

export interface VendorCliInstallInput {
  readonly driver: VendorCliInstallDriver;
  /** The provider instance's environment, with the vendor install folders on PATH. */
  readonly env: NodeJS.ProcessEnv;
  /** Finds a usable CLI, or fails. It runs before the script too, so a usable CLI is never reinstalled. */
  readonly verify?: Effect.Effect<VendorCliExecutable, VendorCliInstallationError>;
  readonly fallback?: VendorCliFallback;
}

export class VendorCliInstallation extends Context.Service<
  VendorCliInstallation,
  {
    readonly start: (
      input: VendorCliInstallInput,
    ) => Effect.Effect<ProviderInstallState, VendorCliInstallationError>;
    readonly cancel: (
      driver: VendorCliInstallDriver,
      operationId: string,
    ) => Effect.Effect<ProviderInstallState, VendorCliInstallationError>;
    readonly state: (driver: VendorCliInstallDriver) => Effect.Effect<ProviderInstallState>;
    readonly changes: (driver: VendorCliInstallDriver) => Stream.Stream<ProviderInstallState>;
  }
>()("t3/provider/VendorCliInstallation") {}

const DISPLAY_NAMES: Record<VendorCliInstallDriver, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
const SCRIPT_TIMEOUT = "15 minutes";
const VERSION_TIMEOUT = "30 seconds";
const OUTPUT_TAIL_CHARS = 4_096;
const FAILURE_OUTPUT_CHARS = 200;
const VERSION_PATTERN = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u;

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";
// The fallback fields a client acts on; a change to any of them makes a finished operation stale.
const FALLBACK_SHOWN_FIELDS = [
  "operationId",
  "phase",
  "version",
  "installedVersion",
  "canRemove",
] as const;
const sameEnvironment = (left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv) => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
};

/** The script's last lines, without color codes or URL queries, short enough for a status line. */
function installerOutputSummary(output: string): string {
  const lines = output
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)/gu, "")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gu, "$1")
    .split(/\r?\n|\r/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let summary = "";
  for (const line of lines.toReversed()) {
    const next = summary ? `${line} ${summary}` : line;
    if (next.length > FAILURE_OUTPUT_CHARS) break;
    summary = next;
  }
  return summary || (lines.at(-1)?.slice(-FAILURE_OUTPUT_CHARS) ?? "");
}

export interface VendorCliInstallationOptions {
  /** The program that runs a vendor command. Tests replace it; the server runs the vendor's script. */
  readonly scriptCommand?: (
    driver: VendorCliInstallDriver,
    platform: NodeJS.Platform,
  ) => { readonly command: string; readonly args: ReadonlyArray<string> };
}

function defaultScriptCommand(driver: VendorCliInstallDriver, platform: NodeJS.Platform) {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        vendorCliInstallCommand(driver, "windows"),
      ],
    };
  }
  return {
    command: "/bin/sh",
    args: ["-c", vendorCliInstallCommand(driver, platform === "darwin" ? "darwin" : "linux")],
  };
}

export const make = Effect.fn("VendorCliInstallation.make")(function* (
  options: VendorCliInstallationOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const serviceScope = yield* Effect.scope;
  const scriptCommand = options.scriptCommand ?? defaultScriptCommand;
  const gate = yield* Semaphore.make(1);
  // Held by the install that runs a script, for its whole run, so at most one script runs per driver.
  const installers = {
    claudeAgent: yield* Semaphore.make(1),
    codex: yield* Semaphore.make(1),
    antigravity: yield* Semaphore.make(1),
  } satisfies Record<VendorCliInstallDriver, Semaphore.Semaphore>;

  const idle = (driver: VendorCliInstallDriver): ProviderInstallState => ({
    driver: ProviderDriverKind.make(driver),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  });
  const states = {
    claudeAgent: yield* SubscriptionRef.make(idle("claudeAgent")),
    codex: yield* SubscriptionRef.make(idle("codex")),
    antigravity: yield* SubscriptionRef.make(idle("antigravity")),
  } satisfies Record<VendorCliInstallDriver, SubscriptionRef.SubscriptionRef<ProviderInstallState>>;
  // An install still running or waiting its turn, by operation id, for cancel.
  const operations = new Map<string, { fiber: Fiber.Fiber<void>; started: ProviderInstallState }>();
  // The newest operation per driver, which a request with the same environment joins.
  const latest = new Map<VendorCliInstallDriver, { operationId: string; env: NodeJS.ProcessEnv }>();
  // Watches the fallback after an operation that had one, so a later change to it supersedes the result.
  const followers = new Map<VendorCliInstallDriver, Fiber.Fiber<void>>();

  const failure = (
    driver: VendorCliInstallDriver,
    operation: string,
    detail: string,
    cause?: unknown,
  ) =>
    new VendorCliInstallationError({
      driver,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  /** Default check: the CLI resolves by name on the instance's PATH and prints a version. */
  const probeBinary = Effect.fn("VendorCliInstallation.probeBinary")(function* (
    driver: VendorCliInstallDriver,
    env: NodeJS.ProcessEnv,
  ) {
    const name = DISPLAY_NAMES[driver];
    const missing = () =>
      failure(driver, "verify", `The ${name} installer finished, but T3 Code cannot find the CLI.`);
    const executablePath = yield* resolveCommandPath(vendorCliBinary(driver), { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (executablePath === null) return yield* missing();
    const spawn = yield* resolveSpawnCommand(executablePath, ["--version"], { env });
    const output = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(spawn.command, spawn.args, {
          env,
          extendEnv: false,
          shell: spawn.shell,
          stdin: "ignore",
          cwd: home,
          forceKillAfter: "2 seconds",
        }),
      );
      const [text, exitCode] = yield* Effect.all(
        [collectUint8StreamText({ stream: child.all, maxBytes: 4_096 }), child.exitCode],
        { concurrency: "unbounded" },
      );
      return Number(exitCode) === 0 ? text.text : null;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(VERSION_TIMEOUT),
      Effect.map(Option.flatMap(Option.fromNullishOr)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(output)) {
      return yield* failure(driver, "verify", `The ${name} CLI was installed but does not start.`);
    }
    return {
      executablePath,
      version: VERSION_PATTERN.exec(output.value)?.[0] ?? null,
    } satisfies VendorCliExecutable;
  });

  /** Runs the vendor script to the end and returns its exit code and the last part of its output. */
  const runScript = Effect.fn("VendorCliInstallation.runScript")(function* (
    driver: VendorCliInstallDriver,
    env: NodeJS.ProcessEnv,
  ) {
    const script = scriptCommand(driver, platform);
    let tail = "";
    const exitCode = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(script.command, script.args, {
          env,
          extendEnv: false,
          // No TTY and no input: a script that asks a question reads end-of-file and stops.
          stdin: "ignore",
          cwd: home,
          // Closing the scope (cancel, timeout, shutdown) stops the script's whole process group.
          forceKillAfter: "5 seconds",
        }),
      );
      yield* child.all.pipe(
        Stream.decodeText(),
        Stream.runForEach((text) =>
          Effect.sync(() => {
            tail = `${tail}${text}`.slice(-OUTPUT_TAIL_CHARS);
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
      return Number(yield* child.exitCode);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: SCRIPT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            failure(
              driver,
              "install",
              `The ${DISPLAY_NAMES[driver]} installer took too long and was stopped.`,
            ),
          ),
      }),
      Effect.mapError((cause) =>
        cause._tag === "VendorCliInstallationError"
          ? cause
          : failure(
              driver,
              "install",
              `Could not run the ${DISPLAY_NAMES[driver]} installer.`,
              cause,
            ),
      ),
    );
    return { exitCode, output: tail };
  });

  const start = Effect.fn("VendorCliInstallation.start")(function* (input: VendorCliInstallInput) {
    const { driver } = input;
    const state = states[driver];
    const name = DISPLAY_NAMES[driver];
    const verify = input.verify ?? probeBinary(driver, input.env);
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const previous = latest.get(driver);
        // The script installs for every environment, but each one verifies on its own PATH.
        if (previous !== undefined && sameEnvironment(previous.env, input.env)) {
          const current = yield* SubscriptionRef.get(state);
          return current.operationId === previous.operationId
            ? current
            : (operations.get(previous.operationId)?.started ?? current);
        }
        const operationId = yield* random.uuidV4();
        const update = (patch: Partial<ProviderInstallState>) =>
          SubscriptionRef.update(state, (value) =>
            value.operationId === operationId ? { ...value, ...patch } : value,
          );
        // The fallback state this operation's result covers; any later change to it makes the
        // result stale. Read before each terminal state is published, so no change is missed.
        let fallbackSeen: ProviderInstallState | undefined;
        const settle = Effect.fnUntraced(function* (patch: Partial<ProviderInstallState>) {
          if (input.fallback) fallbackSeen = yield* input.fallback.state;
          yield* update(patch);
        });
        const succeed = (executable: VendorCliExecutable) =>
          settle({
            phase: "succeeded",
            source: "local",
            executablePath: executable.executablePath,
            installedVersion: executable.version,
            version: executable.version,
            message: null,
          });
        const next: ProviderInstallState = {
          ...idle(driver),
          operationId,
          phase: "verifying",
          message: `Checking for ${name}.`,
        };
        const begin = Effect.gen(function* () {
          const follower = followers.get(driver);
          followers.delete(driver);
          if (follower !== undefined) yield* Fiber.interrupt(follower);
          yield* SubscriptionRef.set(state, next);
        });
        // A request that finds a script running waits for it, then verifies (or installs) itself.
        const holding = yield* installers[driver].takeIfAvailable(1);
        if (holding) yield* begin;

        // Mirrors the fallback's own operation into this one, so clients follow one operation id.
        const runFallback = Effect.fnUntraced(function* (fallback: VendorCliFallback) {
          const mirror = (value: ProviderInstallState) => {
            fallbackSeen = value;
            return update({
              phase: value.phase,
              downloadedBytes: value.downloadedBytes,
              totalBytes: value.totalBytes,
              version: value.version,
              installedVersion: value.installedVersion,
              executablePath: value.executablePath ?? null,
              source: value.source ?? null,
              canRemove: value.canRemove,
              message: value.message,
            });
          };
          // Once the fallback has an operation, a cancel of this one always cancels it too.
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const started = yield* restore(fallback.start).pipe(
                Effect.mapError((error) => failure(driver, "install", error.detail)),
              );
              const fallbackId = started.operationId;
              yield* mirror(started);
              if (fallbackId === null || isTerminal(started)) return;
              yield* restore(
                fallback.changes.pipe(
                  Stream.filter((value) => value.operationId === fallbackId),
                  Stream.takeUntil(isTerminal),
                  Stream.runForEach(mirror),
                ),
              ).pipe(Effect.onInterrupt(() => fallback.cancel(fallbackId).pipe(Effect.ignore)));
            }),
          );
        });

        // Once the fallback state changes (a new operation, a remove, an update check), this
        // result is stale; going idle shows the fallback's own state again.
        const followFallback = Effect.fnUntraced(function* (
          fallback: VendorCliFallback,
          seen: ProviderInstallState,
        ) {
          yield* fallback.changes.pipe(
            Stream.filter((value) => FALLBACK_SHOWN_FIELDS.some((key) => value[key] !== seen[key])),
            Stream.runHead,
          );
          yield* SubscriptionRef.update(state, (value) =>
            value.operationId === operationId ? idle(driver) : value,
          );
        });

        const run = Effect.gen(function* () {
          if (!holding) yield* begin;
          const existing = yield* verify.pipe(Effect.option);
          if (Option.isSome(existing)) return yield* succeed(existing.value);
          yield* update({ phase: "downloading", message: `Running the ${name} installer.` });
          const script = yield* runScript(driver, input.env).pipe(Effect.result);
          const scriptFailure =
            script._tag === "Failure"
              ? script.failure
              : script.success.exitCode !== 0
                ? failure(
                    driver,
                    "install",
                    [
                      `The ${name} installer failed (exit code ${script.success.exitCode}).`,
                      installerOutputSummary(script.success.output),
                    ]
                      .filter(Boolean)
                      .join(" "),
                    // The full tail stays internal; the message carries only a scrubbed summary.
                    script.success.output,
                  )
                : undefined;
          if (scriptFailure === undefined) {
            // Lookups remember a missing command for a while; the CLI exists now.
            (yield* CommandResolutionCache).clear();
            yield* update({ phase: "verifying", message: `Checking the new ${name} CLI.` });
            const installed = yield* verify.pipe(Effect.result);
            if (installed._tag === "Success") return yield* succeed(installed.success);
            if (!input.fallback) return yield* installed.failure;
          } else if (!input.fallback) {
            return yield* scriptFailure;
          }
          yield* Effect.logInfo(
            "Vendor CLI installer did not produce a usable CLI; using fallback.",
            {
              driver,
            },
          );
          yield* runFallback(input.fallback);
        });

        const work = Effect.interruptible(run).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? settle(
                  Cause.hasInterruptsOnly(exit.cause)
                    ? { phase: "cancelled", message: "Installation cancelled." }
                    : {
                        phase: "failed",
                        message: Option.match(Cause.findErrorOption(exit.cause), {
                          onNone: () => `Could not install ${name}.`,
                          onSome: (error) => error.detail,
                        }),
                      },
                )
              : Effect.void,
          ),
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.gen(function* () {
              const current = yield* SubscriptionRef.get(state);
              if (input.fallback && current.operationId === operationId) {
                const seen = fallbackSeen ?? (yield* input.fallback.state);
                const follower = yield* Effect.forkIn(
                  followFallback(input.fallback, seen),
                  serviceScope,
                );
                followers.set(driver, follower);
              }
            }),
          ),
        );
        // Uninterruptible outside `work`, so the permit and the bookkeeping are always released;
        // only waiting for the permit and `run` itself can be interrupted.
        const fiber = yield* Effect.forkIn(
          Effect.gen(function* () {
            if (!holding) yield* Effect.interruptible(installers[driver].take(1));
            yield* work.pipe(Effect.ensuring(installers[driver].release(1)));
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                operations.delete(operationId);
                if (latest.get(driver)?.operationId === operationId) latest.delete(driver);
              }),
            ),
          ),
          serviceScope,
          { uninterruptible: true },
        );
        operations.set(operationId, { fiber, started: next });
        latest.set(driver, { operationId, env: input.env });
        return next;
      }).pipe(Effect.uninterruptible),
    );
  });

  const cancel = Effect.fn("VendorCliInstallation.cancel")(function* (
    driver: VendorCliInstallDriver,
    operationId: string,
  ) {
    const state = states[driver];
    const active = operations.get(operationId);
    if (active === undefined && (yield* SubscriptionRef.get(state)).operationId !== operationId) {
      return yield* failure(
        driver,
        "cancel",
        "This installation is no longer current. Refresh its status before cancelling.",
      );
    }
    if (active !== undefined) yield* Fiber.interrupt(active.fiber);
    const current = yield* SubscriptionRef.get(state);
    // An install still waiting its turn never reached the shared state.
    return current.operationId === operationId || active === undefined
      ? current
      : { ...active.started, phase: "cancelled" as const, message: "Installation cancelled." };
  });

  return VendorCliInstallation.of({
    start,
    cancel,
    state: Effect.fn("VendorCliInstallation.state")(function* (driver) {
      return yield* SubscriptionRef.get(states[driver]);
    }),
    changes: (driver) => SubscriptionRef.changes(states[driver]),
  });
});

export const layer = Layer.effect(VendorCliInstallation, make());
