import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

/**
 * Node reads the system time zone once and keeps it. Any write to `process.env.TZ` makes it read
 * the zone again, even deleting a TZ that is not set. A TZ that is set wins over the system zone.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (yield* HostProcess.isWindows) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const environment = yield* HostProcess.Environment;
    // The directory, because changing the zone replaces the `localtime` link.
    yield* fileSystem.watch("/etc").pipe(
      Stream.filter((event) => event.path === "localtime"),
      Stream.runForEach(() =>
        Effect.sync(() => {
          if (environment.TZ === undefined) delete environment.TZ;
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not watch for system time zone changes", { cause }),
      ),
      Effect.forkScoped,
    );
  }),
);
