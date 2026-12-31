import { resolveCommandPath } from "@dume/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Predicate.isObject(error) && error.code === "EPERM";
  }
};

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// Only names no user variable has: a shell keeps exporting a variable it inherited and reassigned.
const shimScript = (directory: string, shell: string) => `#!/bin/sh
dume_shim_dir=${quote(directory)}
dume_shim_path=":$PATH:"
case "$dume_shim_path" in
  *":$dume_shim_dir/bin:"*)
    dume_shim_path="\${dume_shim_path%%":$dume_shim_dir/bin:"*}:\${dume_shim_path#*":$dume_shim_dir/bin:"}"
    dume_shim_path="\${dume_shim_path#:}"
    PATH="\${dume_shim_path%:}"
    ;;
esac
if [ -n "$ANTIGRAVITY_ROOT_CONVERSATION_ID" ] &&
  [ -r "$dume_shim_dir/sessions/$ANTIGRAVITY_ROOT_CONVERSATION_ID" ]; then
  . "$dume_shim_dir/sessions/$ANTIGRAVITY_ROOT_CONVERSATION_ID"
fi
unset dume_shim_dir dume_shim_path
exec ${quote(shell)} "$@"
`;

/**
 * Gives the commands of each session their own variables although all sessions share one `agy`.
 * agy looks its shell up on PATH and names the session in the command's environment, so a shell
 * found there first can add the rest. An agy that finds its shell another way still runs commands,
 * without the variables.
 */
export const makeAntigravitySessionShell = Effect.fn("makeAntigravitySessionShell")(
  function* (input: { readonly directory: string; readonly environment: NodeJS.ProcessEnv }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(input.directory, { recursive: true, mode: 0o700 });
    // A server that crashed left its folders. A running one, or an instance that drains, needs its.
    for (const entry of yield* fs.readDirectory(input.directory)) {
      const owner = /^(\d+)-/.exec(entry)?.[1];
      if (owner !== undefined && !isRunning(Number(owner))) {
        yield* fs
          .remove(path.join(input.directory, entry), { recursive: true, force: true })
          .pipe(Effect.ignore);
      }
    }
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: input.directory,
      prefix: `${process.pid}-`,
    });
    const bin = path.join(directory, "bin");
    const sessions = path.join(directory, "sessions");
    yield* fs.makeDirectory(bin);
    yield* fs.makeDirectory(sessions, { mode: 0o700 });
    const { PATH } = input.environment;
    for (const name of ["sh", "bash", "zsh"]) {
      const shell = yield* resolveCommandPath(name, { env: input.environment });
      if (shell === null) continue;
      const shim = path.join(bin, name);
      yield* fs.writeFileString(shim, shimScript(directory, path.resolve(shell)));
      yield* fs.chmod(shim, 0o755);
    }
    return {
      environment: PATH ? { PATH: `${bin}:${PATH}` } : {},
      setSessionEnvironment: Effect.fn("AntigravitySessionShell.setSessionEnvironment")(function* (
        sessionId: string,
        environment: Readonly<Record<string, string>>,
      ) {
        if (!/^[\w-]+$/.test(sessionId)) return;
        yield* fs.writeFileString(
          path.join(sessions, sessionId),
          Object.entries(environment)
            .map(([name, value]) => `export ${name}=${quote(value)}\n`)
            .join(""),
          { mode: 0o600 },
        );
      }),
    };
  },
);
