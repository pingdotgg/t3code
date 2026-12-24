import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { actions, decodeGrant, filename, labels, type Action } from "./grants.ts";

export class NativeAppError extends Schema.TaggedError<
  NativeAppError,
  { readonly brand: unique symbol }
>()("NativeAppError", {
  message: Schema.String,
}) {}

const unavailable = () =>
  new NativeAppError({
    message:
      "Open T4 Native Apps on the Linux desktop to check access, or complete this step manually. The host needs a graphical session, Zenity and the requested app.",
  });
const revoked = () =>
  new NativeAppError({
    message: "Native app access was revoked or changed. Check T4 Native Apps on the host.",
  });
const stopped = () =>
  new NativeAppError({ message: "The owner stopped or declined this action. Do not retry." });

interface Request {
  readonly projectId: string;
  readonly threadId: string;
  readonly provider: string;
  readonly action: Action;
  readonly note?: string | undefined;
}

export class NativeApps extends Context.Service<
  NativeApps,
  {
    readonly request: <E, R>(
      input: Request,
      recheck: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, NativeAppError | E, R>;
  }
>()("t3/nativeApps/NativeApps") {}

export const makeEnabled = Effect.gen(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  return Effect.fn("NativeApps.enabled")(
    function* (project: Effect.Effect<string | undefined>) {
      if (Option.isNone(config) || Option.isNone(fs) || Option.isNone(path)) return false;
      const directory = path.value.join(config.value.stateDir, "native-apps");
      if (!(yield* fs.value.exists(directory))) return false;
      const id = yield* project;
      if (!id) return false;
      for (const action of actions) {
        if (yield* fs.value.exists(path.value.join(directory, filename(id, action)))) return true;
      }
      return false;
    },
    Effect.orElseSucceed(() => false),
  );
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join((yield* ServerConfig.ServerConfig).stateDir, "native-apps");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const gate = yield* Semaphore.make(1);

  const run = Effect.fn("NativeApps.run")(
    function* (
      binary: "/usr/bin/zenity" | "/usr/bin/kcalc",
      args: readonly string[],
      text?: string,
    ) {
      const proc = yield* spawner.spawn(
        ChildProcess.make(binary, args, {
          stdin: text === undefined ? "ignore" : Stream.make(new TextEncoder().encode(text)),
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const code = yield* proc.exitCode;
      if (code !== 0) return yield* code === 1 ? stopped() : unavailable();
    },
    Effect.scoped,
    Effect.catchTags({ PlatformError: () => Effect.fail(unavailable()) }),
  );

  const request = Effect.fn("NativeApps.request")(function* <E, R>(
    input: Request,
    recheck: Effect.Effect<void, E, R>,
  ) {
    const { projectId, threadId, provider, action, note } = input;
    if (
      action === "calculator"
        ? note !== undefined
        : action !== "show-note" ||
          !note?.trim() ||
          note.length > 4000 ||
          /[\p{Cf}\p{Cc}]/u.test(note.replaceAll("\n", "").replaceAll("\t", ""))
    ) {
      return yield* new NativeAppError({
        message:
          "Only show-note accepts text. Use 1 to 4000 plain characters without control characters.",
      });
    }
    const file = path.join(directory, filename(projectId, action));
    const read = fs
      .readFileString(file)
      .pipe(Effect.flatMap(decodeGrant), Effect.mapError(revoked));
    const grant = yield* read;
    if (grant.projectId !== projectId || grant.action !== action) return yield* revoked();

    const ready = yield* Deferred.make<void>();
    const watch = fs
      .watch(file, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
      .pipe(Stream.runHead, Effect.mapError(revoked), Effect.andThen(Effect.fail(revoked())));
    const verify = Effect.gen(function* () {
      const latest = yield* read;
      if (
        latest.id !== grant.id ||
        latest.projectId !== projectId ||
        latest.action !== action ||
        latest.title !== grant.title
      )
        return yield* revoked();
      yield* recheck;
    });
    const audit = (decision: string) =>
      Effect.logInfo("T4 native app", { projectId, threadId, provider, action, decision });
    const execute = Effect.gen(function* () {
      yield* Deferred.await(ready);
      yield* verify;
      const label = labels[action];
      const preview = [
        label,
        "Project " + grant.title,
        "Project ID " + projectId,
        "Thread " + threadId,
        "Agent " + provider,
      ]
        .map((line) => line.replace(/[\p{Cf}\p{Cc}]/gu, " "))
        .join("\n");
      yield* run(
        "/usr/bin/zenity",
        [
          "--text-info",
          "--title=T4 · Review native app request",
          "--width=570",
          "--height=400",
          "--checkbox=Allow this action once",
          "--ok-label=Allow once",
          "--cancel-label=Decline",
        ],
        preview + (note === undefined ? "" : "\n\nNote from the agent\n\n" + note),
      );
      yield* verify;
      yield* audit("approved");
      if (action === "show-note") {
        yield* run(
          "/usr/bin/zenity",
          [
            "--text-info",
            "--title=T4 · Agent note",
            "--width=570",
            "--height=400",
            "--ok-label=Done",
            "--cancel-label=Stop",
          ],
          note,
        );
      } else {
        yield* Effect.raceFirst(
          run("/usr/bin/kcalc", []),
          run("/usr/bin/zenity", [
            "--info",
            "--no-markup",
            "--title=T4 · Active app",
            "--text=T4 opened KCalc. Stop closes this calculator.",
            "--ok-label=Stop",
          ]).pipe(Effect.andThen(Effect.fail(stopped()))),
        );
      }
      yield* verify;
    });
    yield* Effect.raceFirst(watch, execute).pipe(
      gate.withPermitsIfAvailable(1),
      Effect.flatMap((result) =>
        result._tag === "Some"
          ? Effect.void
          : Effect.fail(
              new NativeAppError({
                message: "Another native app request is active. Wait for it to finish.",
              }),
            ),
      ),
      Effect.timeoutOrElse({
        duration: "5 minutes",
        orElse: () =>
          Effect.fail(new NativeAppError({ message: "The native app request expired." })),
      }),
      Effect.onExit((exit) => audit(Exit.isSuccess(exit) ? "completed" : "stopped")),
    );
  });
  return NativeApps.of({ request });
});
export const layer = Layer.effect(NativeApps, make);
