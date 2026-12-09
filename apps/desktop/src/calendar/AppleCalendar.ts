import { DesktopCalendarEventsSchema, type DesktopCalendarEvents } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

// The first read asks for access, and macOS waits on the person to answer.
const EVENTS_TIMEOUT = Duration.minutes(2);

const decodeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(DesktopCalendarEventsSchema));

export class AppleCalendar extends Context.Service<
  AppleCalendar,
  { readonly events: Effect.Effect<DesktopCalendarEvents> }
>()("@t3tools/desktop/calendar/AppleCalendar") {}

const unavailable: DesktopCalendarEvents = { access: "unavailable", events: [] };

/** Reads today's and tomorrow's events through the read-only `t3-apple-calendar` helper. */
export const layer = Layer.effect(
  AppleCalendar,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnvironment = yield* HostProcess.Environment;

    let helper: string | undefined;
    if (environment.platform === "darwin") {
      const candidate = environment.isPackaged
        ? environment.path.join(environment.resourcesPath, "apple-calendar", "t3-apple-calendar")
        : environment.path.join(
            environment.rootDir,
            "native",
            "apple-calendar",
            "build",
            environment.processArch,
            "t3-apple-calendar",
          );
      if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
        helper = candidate;
    }

    const read = Effect.scoped(
      Effect.gen(function* () {
        if (helper === undefined) return unavailable;
        const handle = yield* spawner.spawn(
          ChildProcess.make(helper, ["events", "--request"], {
            stdin: "ignore",
            env: hostEnvironment,
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (Number(exitCode) === 0) return yield* decodeOutput(stdout);
        // The helper's stderr is one line and never names an event.
        yield* Effect.logWarning("Apple Calendar helper failed", { exitCode, stderr });
        return unavailable;
      }),
    ).pipe(
      // Leaving the scope kills a helper that outlives its timeout.
      Effect.timeoutOrElse({ duration: EVENTS_TIMEOUT, orElse: () => Effect.succeed(unavailable) }),
      Effect.catch((cause) =>
        Effect.logWarning("Apple Calendar helper did not run", { cause }).pipe(
          Effect.as(unavailable),
        ),
      ),
    );

    // Reads asked for while one runs share it, so focus events cannot stack access prompts.
    let pending: Effect.Effect<DesktopCalendarEvents> | undefined;
    const events = Effect.suspend(() => {
      if (pending !== undefined) return pending;
      return Effect.cached(
        read.pipe(Effect.ensuring(Effect.sync(() => (pending = undefined)))),
      ).pipe(
        Effect.flatMap((shared) => {
          pending = shared;
          return shared;
        }),
      );
    });

    return AppleCalendar.of({ events });
  }),
);
