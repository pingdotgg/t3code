import { type DesktopControlError } from "@t3tools/contracts/desktopControl";
import {
  type TandemCaptureMediaInput,
  type TandemCaptureMediaResult,
  type TandemListRoutinesInput,
  type TandemListRoutinesResult,
  TandemRoutine,
  TandemRoutineError,
  type TandemRunRoutineInput,
  type TandemRunRoutineResult,
  type TandemSaveRoutineInput,
  type TandemSaveRoutineResult,
} from "@t3tools/contracts/tandemRoutines";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { parseCommands } from "./Commands.ts";
import * as DesktopControl from "./DesktopControl.ts";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// A save only checks syntax; a run checks coordinates against the display it runs on.
const ANY_SCREEN = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
const DEFAULT_LIMIT = 25;
const DEFAULT_CLIP_SECONDS = 5;
export const CAPTURE_MAX_FILES = 50;
const CAPTURE_MAX_BYTES = 100 * 1024 * 1024;
/** Retries come right after the call they repeat, so only recent keys are kept. */
const REMEMBERED_KEYS = 100;

const RoutinesFile = Schema.fromJsonString(
  Schema.Struct({ routines: Schema.Array(TandemRoutine) }),
);
const decodeFile = Schema.decodeUnknownEffect(RoutinesFile);
const encodeFile = Schema.encodeEffect(RoutinesFile);

const fail = (reason: TandemRoutineError["reason"], message: string, currentRevision?: number) =>
  new TandemRoutineError({
    reason,
    message,
    ...(currentRevision === undefined ? {} : { currentRevision }),
  });

const storageFailed = () =>
  fail(
    "storage",
    "The Hub could not read or write tandem-routines.json in its state folder. Ask the user to check that file, then call tandem_list_routines.",
  );

const captureFailed = (why: string) =>
  fail("capture-failed", `${why} Call desktop_observe to check the screen, then try again.`);

const remember = <A>(cache: Map<string, A>, key: string, value: A) => {
  cache.set(key, value);
  if (cache.size > REMEMBERED_KEYS) cache.delete(cache.keys().next().value!);
};

const keyOf = (caller: DesktopControl.Caller, ...parts: ReadonlyArray<string>) =>
  [caller.threadId ?? "", ...parts].join("\n");

export class TandemRoutines extends Context.Service<
  TandemRoutines,
  {
    readonly list: (
      input: TandemListRoutinesInput,
    ) => Effect.Effect<TandemListRoutinesResult, TandemRoutineError>;
    readonly save: (
      input: TandemSaveRoutineInput,
      caller: DesktopControl.Caller,
    ) => Effect.Effect<TandemSaveRoutineResult, TandemRoutineError>;
    readonly run: (
      input: TandemRunRoutineInput,
      caller: DesktopControl.Caller,
    ) => Effect.Effect<TandemRunRoutineResult, TandemRoutineError | DesktopControlError>;
    readonly capture: (
      input: TandemCaptureMediaInput,
      caller: DesktopControl.Caller,
    ) => Effect.Effect<TandemCaptureMediaResult, TandemRoutineError | DesktopControlError>;
  }
>()("t3/desktopControl/TandemRoutines") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService;
  const desktop = yield* DesktopControl.DesktopControl;
  const processes = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(config.stateDir, "tandem-routines.json");
  const captureDir = path.join(config.stateDir, "tandem-captures");
  const writing = yield* Semaphore.make(1);
  const running = yield* Semaphore.make(1);
  const capturing = yield* Semaphore.make(1);
  const created = new Map<string, TandemSaveRoutineResult>();
  const ran = new Map<string, Effect.Effect<TandemRunRoutineResult, TandemRoutineError>>();
  const captured = new Map<string, TandemCaptureMediaResult>();

  const enabled = settings.getSettings.pipe(
    Effect.mapError(() => fail("off", "The Hub could not read its settings. Try again.")),
    Effect.filterOrFail(
      (current) => current.tandemRoutinesEnabled,
      () =>
        fail(
          "off",
          "Tandem routines and capture are off. Ask the user to turn them on in The Hub's Settings → Tandem.",
        ),
    ),
    Effect.asVoid,
  );

  const read = Effect.gen(function* () {
    if (!(yield* fs.exists(file))) return [];
    return (yield* decodeFile(yield* fs.readFileString(file))).routines;
  }).pipe(Effect.mapError(storageFailed));

  const write = (routines: ReadonlyArray<TandemRoutine>) =>
    encodeFile({ routines }).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(storageFailed),
    );

  const find = (routines: ReadonlyArray<TandemRoutine>, ref: string) => {
    const found = routines.find((routine) => routine.name === ref || routine.id === ref);
    return found === undefined
      ? Effect.fail(
          fail(
            "not-found",
            `There is no routine ${ref}. Call tandem_list_routines to see the names, or tandem_save_routine with action create.`,
          ),
        )
      : Effect.succeed(found);
  };

  const checkSteps = (steps: string) => {
    const parsed = parseCommands(steps, ANY_SCREEN);
    return parsed.ok
      ? Effect.void
      : Effect.fail(
          fail(
            "invalid-input",
            `Step line ${parsed.line}: ${parsed.reason} Nothing was saved. Fix \`steps\` and call tandem_save_routine again.`,
          ),
        );
  };

  const list: TandemRoutines["Service"]["list"] = Effect.fn("TandemRoutines.list")(
    function* (input) {
      yield* enabled;
      const query = input.query?.trim().toLowerCase() ?? "";
      const matches = (yield* read)
        .filter((routine) =>
          [routine.name, routine.title, routine.description ?? ""].some((text) =>
            text.toLowerCase().includes(query),
          ),
        )
        .toSorted((a, b) => a.name.localeCompare(b.name));
      const routines = matches.slice(0, input.limit ?? DEFAULT_LIMIT);
      return { routines, total: matches.length, truncated: routines.length < matches.length };
    },
  );

  const save: TandemRoutines["Service"]["save"] = Effect.fn("TandemRoutines.save")(
    function* (input, caller) {
      yield* enabled;
      return yield* writing.withPermits(1)(
        Effect.gen(function* () {
          const routines = yield* read;
          const now = DateTime.formatIso(yield* DateTime.now);
          const description = input.description?.trim();
          if (input.action === "create") {
            const key =
              input.idempotencyKey === undefined ? undefined : keyOf(caller, input.idempotencyKey);
            const before = key === undefined ? undefined : created.get(key);
            if (before !== undefined) return before;
            if (!NAME.test(input.name)) {
              return yield* fail(
                "invalid-input",
                "`name` must be up to 64 lowercase letters, digits and dashes, e.g. datto-rmm-components. Call tandem_save_routine again with such a name.",
              );
            }
            const taken = routines.find((routine) => routine.name === input.name);
            if (taken !== undefined) {
              return yield* fail(
                "exists",
                `A routine named ${input.name} already exists at revision ${taken.revision}. Call tandem_save_routine with action update, or choose another name.`,
                taken.revision,
              );
            }
            const steps = input.steps ?? "";
            yield* checkSteps(steps);
            const routine: TandemRoutine = {
              id: yield* random.uuidV4().pipe(Effect.mapError(storageFailed)),
              name: input.name,
              title: input.title?.trim() || input.name,
              ...(description ? { description } : {}),
              steps,
              revision: 1,
              createdAt: now,
              updatedAt: now,
            };
            yield* write([...routines, routine]);
            const result = { action: input.action, routine };
            if (key !== undefined) remember(created, key, result);
            return result;
          }
          const current = yield* find(routines, input.name);
          if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
            return yield* fail(
              "conflict",
              `Routine ${current.name} is at revision ${current.revision}, not ${input.expectedRevision}. Nothing changed. Call tandem_list_routines to read it, then retry with expectedRevision ${current.revision}.`,
              current.revision,
            );
          }
          if (input.action === "remove") {
            yield* write(routines.filter((routine) => routine.id !== current.id));
            return { action: input.action, routine: current };
          }
          if (input.steps !== undefined) yield* checkSteps(input.steps);
          const { description: previous, ...rest } = current;
          const kept = description ?? previous;
          const routine: TandemRoutine = {
            ...rest,
            title: input.title?.trim() || current.title,
            ...(kept ? { description: kept } : {}),
            steps: input.steps ?? current.steps,
            revision: current.revision + 1,
            updatedAt: now,
          };
          yield* write(routines.map((other) => (other.id === current.id ? routine : other)));
          return { action: input.action, routine };
        }),
      );
    },
  );

  const run: TandemRoutines["Service"]["run"] = Effect.fn("TandemRoutines.run")(
    function* (input, caller) {
      yield* enabled;
      return yield* running.withPermits(1)(
        Effect.gen(function* () {
          const routine = yield* find(yield* read, input.name);
          const key =
            input.idempotencyKey === undefined
              ? undefined
              : keyOf(caller, routine.id, input.idempotencyKey);
          const before = key === undefined ? undefined : ran.get(key);
          if (before !== undefined) return yield* before;
          const done = yield* desktop
            .act({ display: input.display, commands: routine.steps }, caller)
            .pipe(
              Effect.catchTags({
                DesktopCommandError: (error) =>
                  Effect.fail(
                    fail(
                      "step-failed",
                      `Routine ${routine.name}: ${error.message} Call desktop_observe to check the display's size, then tandem_save_routine to fix the steps.`,
                    ),
                  ),
              }),
            );
          const stepsRun = done.results.filter((result) => result.status === "done").length;
          const failed = done.results.find((result) => result.status === "failed");
          const outcome: Effect.Effect<TandemRunRoutineResult, TandemRoutineError> =
            failed !== undefined && done.stopped === undefined
              ? Effect.fail(
                  fail(
                    "step-failed",
                    `Routine ${routine.name} failed at \`${failed.line}\`${failed.detail ? `: ${failed.detail}` : "."} ${stepsRun} steps ran before it. Call desktop_observe to see the screen, then tandem_save_routine to fix the steps.`,
                  ),
                )
              : Effect.succeed({
                  routineName: routine.name,
                  revision: routine.revision,
                  stepsRun,
                  ...(done.stopped === undefined ? {} : { stopped: done.stopped }),
                  ...(done.tandemRules === undefined ? {} : { tandemRules: done.tandemRules }),
                });
          if (key !== undefined) remember(ran, key, outcome);
          return yield* outcome;
        }),
      );
    },
  );

  /** Oldest first out, by the timestamp the names start with; the newest always stays. */
  const prune = Effect.gen(function* () {
    const names = (yield* fs.readDirectory(captureDir)).toSorted().toReversed();
    let kept = 0;
    let bytes = 0;
    for (const name of names) {
      const full = path.join(captureDir, name);
      bytes += Number((yield* fs.stat(full)).size);
      kept += 1;
      if (kept > 1 && (kept > CAPTURE_MAX_FILES || bytes > CAPTURE_MAX_BYTES)) {
        yield* fs.remove(full);
      }
    }
  }).pipe(Effect.ignore({ log: true }));

  const record = Effect.fn("TandemRoutines.record")(function* (
    display: number,
    seconds: number,
    filePath: string,
  ) {
    const recorded = yield* processes
      .run({
        command: "/usr/sbin/screencapture",
        // screencapture counts displays from 1, the main one.
        args: ["-x", "-v", "-V", String(seconds), "-D", String(display + 1), filePath],
        timeout: Duration.seconds(seconds + 10),
      })
      .pipe(Effect.mapError(() => captureFailed("macOS did not finish the screen recording.")));
    if (recorded.code !== 0) {
      return yield* captureFailed(
        `screencapture failed: ${recorded.stderr.trim().slice(0, 300) || `exit ${recorded.code}`}.`,
      );
    }
  });

  const capture: TandemRoutines["Service"]["capture"] = Effect.fn("TandemRoutines.capture")(
    function* (input, caller) {
      yield* enabled;
      return yield* capturing.withPermits(1)(
        Effect.gen(function* () {
          const key =
            input.idempotencyKey === undefined ? undefined : keyOf(caller, input.idempotencyKey);
          const before = key === undefined ? undefined : captured.get(key);
          if (
            before !== undefined &&
            (yield* fs.exists(before.filePath).pipe(Effect.orElseSucceed(() => false)))
          ) {
            return before;
          }
          const mode = input.mode ?? "screenshot";
          const shot = yield* desktop.snapshot({ display: input.display }, caller);
          const label =
            input.label
              ?.toLowerCase()
              .replaceAll(/[^a-z0-9]+/g, "-")
              .slice(0, 40)
              .replaceAll(/^-+|-+$/g, "") || mode;
          const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(/[:.]/g, "-");
          const filePath = path.join(
            captureDir,
            `${stamp}-${label}.${mode === "clip" ? "mov" : "jpg"}`,
          );
          const unwritable = () => captureFailed("The Hub could not write the capture file.");
          yield* fs
            .makeDirectory(captureDir, { recursive: true })
            .pipe(Effect.mapError(unwritable));
          const seconds = input.seconds ?? DEFAULT_CLIP_SECONDS;
          if (mode === "clip") {
            yield* record(shot.display, seconds, filePath);
          } else {
            yield* fs
              .writeFile(filePath, Buffer.from(shot.data, "base64"))
              .pipe(Effect.mapError(unwritable));
          }
          const size = yield* fs.stat(filePath).pipe(
            Effect.map((info) => Number(info.size)),
            Effect.option,
          );
          if (Option.isNone(size) || size.value === 0) {
            return yield* captureFailed("The capture produced no file.");
          }
          const result: TandemCaptureMediaResult = {
            filePath,
            sizeBytes: size.value,
            ...(mode === "clip"
              ? { mimeType: "video/quicktime", durationSeconds: seconds }
              : { mimeType: "image/jpeg", width: shot.width, height: shot.height }),
          };
          yield* prune;
          if (key !== undefined) remember(captured, key, result);
          return result;
        }),
      );
    },
  );

  return TandemRoutines.of({ list, save, run, capture });
});

export const layer = Layer.effect(TandemRoutines, make);
