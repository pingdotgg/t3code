import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";

/**
 * Starts an agent in `cwd` and not in the server's directory: that is $HOME on packaged desktop,
 * and an agent may index it. One that cannot be spawned is started again after creating `cwd`;
 * one that still does not start (its `launchError`) runs in `fallbackCwd`, as a relative script needs.
 */
export const launchInProbeDirectory = <A, E, R>(input: {
  readonly cwd: string;
  readonly fallbackCwd: string | undefined;
  readonly launch: (cwd: string) => Effect.Effect<A, E, R>;
  readonly launchError: (error: E) => unknown;
}): Effect.Effect<A, E, R | FileSystem.FileSystem> => {
  const fallbackCwd = input.fallbackCwd;
  if (fallbackCwd === undefined) return input.launch(input.cwd);
  const notSpawned = (error: E) => Predicate.isTagged(input.launchError(error), "AcpSpawnError");
  const notStarted = (error: E) =>
    notSpawned(error) || Predicate.isTagged(input.launchError(error), "AcpProcessExitedError");
  return input.launch(input.cwd).pipe(
    Effect.catchIf(notSpawned, () =>
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.makeDirectory(input.cwd, { recursive: true })),
        Effect.ignore,
        Effect.andThen(input.launch(input.cwd)),
      ),
    ),
    Effect.catchIf(notStarted, () => input.launch(fallbackCwd)),
  );
};
