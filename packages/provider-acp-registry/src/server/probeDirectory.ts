import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

export interface AcpRegistryProbeDirectory {
  readonly cwd: string;
  /** The server's directory, when `cwd` replaces it. */
  readonly fallbackCwd: string | undefined;
}

/**
 * Status checks and sign-in start the agent in the server's directory, where a project's own
 * models and commands are. When that is the home folder or above it (packaged desktop, a
 * service), an agent may index all of home, so a folder in the caches replaces it.
 */
export const selectAcpRegistryProbeDirectory = Effect.fn("AcpRegistryDriver.selectProbeDirectory")(
  function* (input: { readonly serverCwd: string; readonly cacheDir: string }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const server: AcpRegistryProbeDirectory = { cwd: input.serverCwd, fallbackCwd: undefined };
    const holds = (directory: string, child: string) => {
      const relative = path.relative(directory, child);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    };
    if (!holds(input.serverCwd, home)) {
      // Either may be reached through a symlink, such as a home folder on another volume.
      const real = yield* Effect.all(
        [fileSystem.realPath(input.serverCwd), fileSystem.realPath(home)],
        { concurrency: 2 },
      ).pipe(Effect.option);
      if (real._tag === "None" || !holds(...real.value)) return server;
    }
    const cwd = path.join(input.cacheDir, "acp-registry-status-probe");
    return yield* fileSystem.makeDirectory(cwd, { recursive: true }).pipe(
      Effect.as({ cwd, fallbackCwd: input.serverCwd }),
      Effect.orElseSucceed(() => server),
    );
  },
);

/**
 * Starts the agent in `cwd`. One whose process ends or cannot be spawned (its `launchError`) is
 * started again in `fallbackCwd`: its command may name files relative to the server's directory.
 */
export const launchInProbeDirectory = <A, E, R>(input: {
  readonly directory: AcpRegistryProbeDirectory;
  readonly launch: (cwd: string) => Effect.Effect<A, E, R>;
  readonly launchError: (error: E) => unknown;
}): Effect.Effect<A, E, R> => {
  const { cwd, fallbackCwd } = input.directory;
  if (fallbackCwd === undefined) return input.launch(cwd);
  return input.launch(cwd).pipe(
    Effect.catchIf(
      (error) => {
        const launchError = input.launchError(error);
        return (
          Predicate.isTagged(launchError, "AcpProcessExitedError") ||
          Predicate.isTagged(launchError, "AcpSpawnError")
        );
      },
      () => input.launch(fallbackCwd),
    ),
  );
};
