import { resolveCommandPath } from "@t3tools/shared/shell";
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
const shimScript = (directory: string, sessions: string, shell: string) => `#!/bin/sh
t3_shim_dir=${quote(directory)}
t3_shim_sessions=${quote(sessions)}
t3_shim_path=":$PATH:"
case "$t3_shim_path" in
  *":$t3_shim_dir/bin:"*)
    t3_shim_path="\${t3_shim_path%%":$t3_shim_dir/bin:"*}:\${t3_shim_path#*":$t3_shim_dir/bin:"}"
    t3_shim_path="\${t3_shim_path#:}"
    PATH="\${t3_shim_path%:}"
    ;;
esac
if [ -n "$ANTIGRAVITY_ROOT_CONVERSATION_ID" ]; then
  if [ -r "$t3_shim_sessions/$ANTIGRAVITY_ROOT_CONVERSATION_ID" ]; then
    . "$t3_shim_sessions/$ANTIGRAVITY_ROOT_CONVERSATION_ID"
  elif [ -r "$t3_shim_dir/threads/$ANTIGRAVITY_ROOT_CONVERSATION_ID" ]; then
    . "$t3_shim_dir/threads/$ANTIGRAVITY_ROOT_CONVERSATION_ID"
  fi
fi
unset t3_shim_dir t3_shim_sessions t3_shim_path
exec ${quote(shell)} "$@"
`;

const exportScript = (environment: Readonly<Record<string, string>>) =>
  Object.entries(environment)
    .map(([name, value]) => `export ${name}=${quote(value)}\n`)
    .join("");

/** Makes this process's own folder in `root`, which goes when the scope closes. */
const makeProcessDirectory = Effect.fn("makeProcessDirectory")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  // A server that crashed left its folders. A running one, or an instance that drains, needs its.
  for (const entry of yield* fs.readDirectory(root)) {
    const owner = /^(\d+)-/.exec(entry)?.[1];
    if (owner !== undefined && !isRunning(Number(owner))) {
      yield* fs
        .remove(path.join(root, entry), { recursive: true, force: true })
        .pipe(Effect.ignore);
    }
  }
  return yield* fs.makeTempDirectoryScoped({ directory: root, prefix: `${process.pid}-` });
});

/**
 * Gives the commands of each session their own variables although all sessions share one `agy`.
 * agy looks its shell up on PATH and names the session in the command's environment, so a shell
 * found there first can add the rest. An agy that finds its shell another way still runs commands,
 * without the variables.
 */
export const makeAntigravitySessionShell = Effect.fn("makeAntigravitySessionShell")(
  function* (input: {
    /** Sandboxed commands of every session can read this, so it holds no credentials. */
    readonly directory: string;
    /** Each session's variables with its MCP credentials. agy's macOS sandbox cannot read this. */
    readonly sessionsDirectory: string;
    readonly environment: NodeJS.ProcessEnv;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* makeProcessDirectory(input.directory);
    const sessions = yield* makeProcessDirectory(input.sessionsDirectory);
    const bin = path.join(directory, "bin");
    const threads = path.join(directory, "threads");
    yield* fs.makeDirectory(bin);
    yield* fs.makeDirectory(threads);
    const { PATH } = input.environment;
    for (const name of ["sh", "bash", "zsh"]) {
      const shell = yield* resolveCommandPath(name, { env: input.environment });
      if (shell === null) continue;
      const shim = path.join(bin, name);
      yield* fs.writeFileString(shim, shimScript(directory, sessions, path.resolve(shell)));
      yield* fs.chmod(shim, 0o755);
    }
    return {
      environment: PATH ? { PATH: `${bin}:${PATH}` } : {},
      setSessionEnvironment: Effect.fn("AntigravitySessionShell.setSessionEnvironment")(function* (
        sessionId: string,
        environment: Readonly<Record<string, string>>,
      ) {
        if (!/^[\w-]+$/.test(sessionId)) return;
        yield* fs.writeFileString(path.join(sessions, sessionId), exportScript(environment), {
          mode: 0o600,
        });
        const { T3CODE_THREAD_ID } = environment;
        if (T3CODE_THREAD_ID === undefined) return;
        yield* fs.writeFileString(
          path.join(threads, sessionId),
          exportScript({ T3CODE_THREAD_ID }),
          { mode: 0o600 },
        );
      }),
    };
  },
);
