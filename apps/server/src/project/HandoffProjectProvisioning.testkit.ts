import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "../vcs/VcsProcess.ts";

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffProjectProvisioning.testkit",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** Points git at a stand-in for ssh for the whole process; returns how to undo it. */
function useSsh(command: string): () => void {
  const before = [
    ["GIT_SSH_COMMAND", process.env.GIT_SSH_COMMAND],
    ["GIT_SSH_VARIANT", process.env.GIT_SSH_VARIANT],
  ] as const;
  process.env.GIT_SSH_COMMAND = command;
  process.env.GIT_SSH_VARIANT = "simple";
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/**
 * An origin only reachable over SSH, as on a forge, and the laptop's clone of it. Both
 * machines reach it through a stand-in for ssh, so a clone there runs under the same
 * https-and-ssh-only rules as against a real forge. While `hold` exists, the forge stalls.
 */
export const makeForge = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-forge-" });
  const forge = path.join(root, "forge");
  const origin = path.join(forge, "acme", "handoff-app.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(path.join(seed, "packages", "app"), { recursive: true });
  yield* fileSystem.makeDirectory(path.dirname(origin), { recursive: true });
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* fileSystem.writeFileString(
    path.join(seed, "packages", "app", "index.ts"),
    "export const app = 1;\n",
  );
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  const remoteUrl = "git@forge.test:acme/handoff-app.git";
  yield* git(laptopRepo, ["remote", "set-url", "origin", remoteUrl]);
  const hold = path.join(root, "hold");
  const ssh = path.join(root, "fake-ssh");
  // Runs the remote command git asks for (its last argument) inside the forge.
  yield* fileSystem.writeFileString(
    ssh,
    `#!/bin/sh\nfor last; do :; done\nwhile [ -e '${hold}' ]; do sleep 0.05; done\ncd '${forge}' && exec sh -c "$last"\n`,
  );
  yield* fileSystem.chmod(ssh, 0o755);
  yield* Effect.acquireRelease(
    Effect.sync(() => useSsh(ssh)),
    (restore) => Effect.sync(restore),
  );
  yield* Effect.addFinalizer(() => fileSystem.remove(hold, { force: true }).pipe(Effect.ignore));
  return {
    root,
    origin,
    laptopRepo,
    remoteUrl,
    hold,
    baseDirectory: path.join(root, "box-projects"),
    destination: path.join(root, "box-projects", "handoff-app"),
  };
});
