// oxlint-disable effecttsgo/node-builtin-import -- execvp's X_OK test has no Effect FileSystem equivalent.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import { ENV, envTrampoline, supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CommandLine from "effect/process/CommandLine";

// libuv's _PATH_DEFPATH, searched when the child environment has no PATH.
const DEFAULT_PATH = "/usr/bin:/bin";

export const AccessProbe = Context.Reference<typeof NodeFSP.access>(
  "t3/process/NonBlockingSpawner/AccessProbe",
  { defaultValue: () => NodeFSP.access },
);

/**
 * Lets an uninterruptible spawn be interrupted during its path checks, and only there: once the
 * native launch begins, its caller must get the pid to signal the process.
 */
export const InterruptiblePathChecks = Context.Reference<boolean>(
  "t3/process/NonBlockingSpawner/InterruptiblePathChecks",
  { defaultValue: () => false },
);

/**
 * Launches without the path checks, which cost a busy event loop some twenty turns and only give a
 * failed launch its native error. The caller tests the exit with `isLaunchFailure` and, when true,
 * spawns again with the checks on to get that error.
 */
export const DeferPathChecks = Context.Reference<boolean>(
  "t3/process/NonBlockingSpawner/DeferPathChecks",
  { defaultValue: () => false },
);

/** Whether GNU `env` exited because it could not enter the cwd or run the command, which never ran. */
export const isLaunchFailure = (exitCode: number | null, stderr: string) =>
  exitCode !== null && exitCode >= 125 && exitCode <= 127 && stderr.startsWith(`${ENV}: `);

interface PendingCheck {
  readonly directory: string;
  readonly run: () => Promise<NodeJS.ErrnoException | undefined>;
  readonly resume: (error: NodeJS.ErrnoException | undefined) => void;
}

// A check on a hung mount holds a libuv threadpool thread until the mount answers, and the
// pool's four threads also compress every WebSocket frame. Checks therefore run one at a time
// per directory and two at a time overall; the rest wait without holding a thread. Interruption
// drops a waiting check, but a running one keeps its slot and directory until its call returns.
const CHECK_LIMIT = 2;
// A directory has an entry while one of its checks runs or is in `waiting`.
const directoryWaiters = new Map<string, Set<PendingCheck>>();
const waiting = new Set<PendingCheck>();
let running = 0;

// The `#!` interpreter of a script.
const shebangInterpreter = async (path: string | Buffer, signal: AbortSignal) => {
  const file = await NodeFSP.open(path, "r").catch(() => undefined);
  if (file === undefined) return undefined;
  try {
    if (signal.aborted) return undefined;
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) return undefined;
    // Kept as bytes: the kernel reads the path undecoded.
    const isBlank = (byte: number | undefined) => byte === 0x20 || byte === 0x09;
    let start = 2;
    while (start < bytesRead && isBlank(buffer[start])) start++;
    let end = start;
    while (end < bytesRead && !isBlank(buffer[end]) && buffer[end] !== 0x0a) end++;
    // Linux refuses an interpreter cut off by its 256-byte read with ENOEXEC, and execvp then
    // runs the script with the shell.
    if (end === buffer.length) return undefined;
    return end === start ? undefined : Buffer.from(buffer.subarray(start, end));
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
};

const access = async (
  path: string,
  mode: number,
  cwd: string | undefined,
  probeAccess: typeof NodeFSP.access,
  signal: AbortSignal,
) => {
  try {
    // Follows `#!` interpreters, each of which execve fails on as it would on the script itself.
    for (let depth = 0, target: string | Buffer = path; ; depth++) {
      await probeAccess(target, mode);
      if (signal.aborted || mode !== NodeFS.constants.X_OK) return undefined;
      const stats = await NodeFSP.stat(target);
      if (signal.aborted) return undefined;
      // X_OK passes on a searchable directory, which Linux execve refuses with EACCES.
      if (stats.isDirectory()) {
        return Object.assign(new Error(`access '${target.toString()}'`), { code: "EACCES" });
      }
      // Opening a FIFO would wait for a writer.
      if (!stats.isFile()) return undefined;
      // Linux execve runs at most five scripts before the next file fails with ELOOP.
      if (depth > 5) {
        return Object.assign(new Error(`access '${target.toString()}'`), { code: "ELOOP" });
      }
      const interpreter = await shebangInterpreter(target, signal);
      if (signal.aborted || interpreter === undefined) return undefined;
      target =
        cwd === undefined || interpreter[0] === 0x2f
          ? interpreter
          : Buffer.concat([Buffer.from(`${cwd}/`), interpreter]);
    }
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
};

const takeFirst = (queue: Set<PendingCheck> | undefined) => {
  const [first] = queue ?? [];
  if (first !== undefined) queue?.delete(first);
  return first;
};

const startCheck = (entry: PendingCheck) => {
  void entry.run().then((error) => {
    releaseDirectory(entry.directory);
    // A waiter takes over the slot.
    const next = takeFirst(waiting);
    if (next === undefined) running--;
    else startCheck(next);
    entry.resume(error);
  });
};

const enqueue = (entry: PendingCheck) => {
  if (running < CHECK_LIMIT) {
    running++;
    startCheck(entry);
  } else {
    waiting.add(entry);
  }
};

const releaseDirectory = (directory: string) => {
  const next = takeFirst(directoryWaiters.get(directory));
  if (next === undefined) directoryWaiters.delete(directory);
  else enqueue(next);
};

const cancelCheck = (entry: PendingCheck) => {
  if (waiting.delete(entry)) releaseDirectory(entry.directory);
  else directoryWaiters.get(entry.directory)?.delete(entry);
};

/** The errno error of `access(path, mode)`, or undefined when it passes. */
const check = (directory: string, path: string, mode: number, cwd?: string) =>
  Effect.flatMap(AccessProbe, (probeAccess) =>
    Effect.callback<NodeJS.ErrnoException | undefined>((resume, signal) => {
      const entry: PendingCheck = {
        directory,
        run: () => access(path, mode, cwd, probeAccess, signal),
        resume: (error) => resume(Effect.succeed(error)),
      };
      const waiters = directoryWaiters.get(directory);
      if (waiters === undefined) {
        directoryWaiters.set(directory, new Set());
        enqueue(entry);
      } else {
        waiters.add(entry);
      }
      return Effect.sync(() => cancelCheck(entry));
    }),
  );

// The PATH the child searches, from the environment Effect's Node spawner gives it.
const childPath = ({ env, extendEnv }: ChildProcess.CommandOptions) => {
  if (env === undefined) return process.env.PATH;
  if (!Object.hasOwn(env, "PATH")) return extendEnv === true ? process.env.PATH : undefined;
  const value = env.PATH;
  return value === undefined || !Redacted.isRedacted(value) ? value : Redacted.value(value);
};

// The spawn error Effect's Node spawner reports when execvp fails with `code`.
const spawnFailure = (command: ChildProcess.StandardCommand, code: "ENOENT" | "EACCES") => {
  const syscall = `spawn ${command.command}`;
  return PlatformError.systemError({
    _tag: code === "ENOENT" ? "NotFound" : "PermissionDenied",
    module: "ChildProcess",
    method: "spawn",
    pathOrDescriptor: CommandLine.display([command.command, ...command.args], { format: "posix" }),
    syscall,
    cause: Object.assign(new Error(`${syscall} ${code}`), {
      errno: code === "ENOENT" ? -2 : -13,
      code,
      syscall,
      path: command.command,
      spawnargs: command.args.map((arg) => (Redacted.isRedacted(arg) ? "<redacted>" : arg)),
    }),
  });
};

// Node throws ENOTDIR and ELOOP synchronously, without the command, and Effect's spawner maps the throw.
const thrownSpawnFailure = (command: ChildProcess.StandardCommand, code: "ENOTDIR" | "ELOOP") =>
  PlatformError.systemError({
    _tag: "BadResource",
    module: "ChildProcess",
    method: "spawn",
    pathOrDescriptor: CommandLine.display([command.command, ...command.args], { format: "posix" }),
    syscall: "spawn",
    cause: Object.assign(new Error(`spawn ${code}`), {
      errno: code === "ENOTDIR" ? -20 : -40,
      code,
      syscall: "spawn",
    }),
  });

// The error of the `FileSystem.access(cwd)` Effect's Node spawner runs before it spawns.
const cwdFailure = (cwd: string, cause: NodeJS.ErrnoException) =>
  PlatformError.systemError({
    _tag:
      cause.code === "ENOENT"
        ? "NotFound"
        : cause.code === "EACCES" || cause.code === "EPERM"
          ? "PermissionDenied"
          : cause.code === "ENOTDIR" || cause.code === "ELOOP"
            ? "BadResource"
            : "Unknown",
    module: "FileSystem",
    method: "access",
    pathOrDescriptor: cwd,
    syscall: cause.syscall,
    cause,
  });

/**
 * Fails as a native spawn does when the command is missing or not executable: callers read
 * that error to tell a CLI that is not installed from one that failed. When PATH is exhausted,
 * execvp reports EACCES if any candidate was denied, or the last lookup error otherwise.
 */
const findExecutable = Effect.fnUntraced(function* (
  command: ChildProcess.StandardCommand,
  cwd: string | undefined,
) {
  // Joined as text: the kernel resolves `..` after a symlink differently from a normalized path.
  const fromCwd = (path: string) =>
    cwd === undefined || path.startsWith("/") ? path : `${cwd}/${path}`;
  const candidates = command.command.includes("/")
    ? [fromCwd(command.command)]
    : (childPath(command.options) ?? DEFAULT_PATH)
        .split(":")
        .map((entry) => `${fromCwd(entry || ".")}/${command.command}`);
  let failure: "ENOENT" | "EACCES" | "ENOTDIR" = "ENOENT";
  for (const candidate of candidates) {
    const error = yield* check(
      candidate.slice(0, candidate.lastIndexOf("/")) || "/",
      candidate,
      NodeFS.constants.X_OK,
      cwd,
    );
    const code = error?.code;
    if (code === "ELOOP") return yield* thrownSpawnFailure(command, "ELOOP");
    // Any other errno is left for `env` to report through its exit code.
    if (code !== "ENOENT" && code !== "EACCES" && code !== "ENOTDIR") return;
    if (failure !== "EACCES") failure = code;
  }
  if (failure === "ENOTDIR") return yield* thrownSpawnFailure(command, "ENOTDIR");
  return yield* spawnFailure(command, failure);
});

const hasNul = (value: string | Redacted.Redacted<string>) =>
  (Redacted.isRedacted(value) ? Redacted.value(value) : value).includes("\0");

// Effect deletes undefined env entries before Node validates keys or values.
const hasEnvNul = (env: ChildProcess.CommandOptions["env"]) =>
  env !== undefined &&
  Object.entries(env).some(
    ([key, value]) => value !== undefined && (key.includes("\0") || hasNul(value)),
  );

const make = Effect.gen(function* () {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  if ((yield* HostProcess.Platform) !== "linux") return native;
  if (!(yield* Effect.promise(supportsEnvChdir))) return native;
  const path = yield* Path.Path;

  // Runs inside the NonBlockingSpawner.spawn span.
  const prepareStandard = Effect.fnUntraced(function* (input: ChildProcess.StandardCommand) {
    const { cwd: givenCwd, shell, ...options } = input.options;
    // Effect and Node reject a shell command with arguments, and NUL bytes, themselves.
    if (
      (shell && input.args.length > 0) ||
      hasNul(input.command) ||
      input.args.some(hasNul) ||
      (givenCwd !== undefined && givenCwd.includes("\0")) ||
      hasEnvNul(options.env)
    ) {
      return input;
    }
    // Node's shell mode on Unix, spelled out so the trampoline can run it.
    const command = shell
      ? ChildProcess.make(typeof shell === "string" ? shell : "/bin/sh", ["-c", input.command])
      : input;
    // Checked as given and entered resolved, as Effect's Node spawner does.
    const cwd = givenCwd === undefined ? undefined : path.resolve(givenCwd);
    const trampoline = envTrampoline(command.command, command.args, cwd);
    if (trampoline === undefined) return input;
    const launch = ChildProcess.make(trampoline.command, trampoline.args, options);
    if (yield* DeferPathChecks) return launch;
    if (givenCwd !== undefined && cwd !== undefined) {
      const error = yield* check(cwd, givenCwd, NodeFS.constants.F_OK);
      if (error !== undefined) return yield* cwdFailure(givenCwd, error);
      // Resolving `.` fails as the child's chdir would: ENOTDIR on a file, EACCES unsearchable.
      const chdirError = yield* check(cwd, `${cwd}/.`, NodeFS.constants.F_OK);
      if (chdirError?.code === "ENOTDIR") return yield* thrownSpawnFailure(command, "ENOTDIR");
      if (chdirError?.code === "EACCES") return yield* spawnFailure(command, "EACCES");
    }
    yield* findExecutable(ChildProcess.make(command.command, command.args, options), cwd);
    return launch;
  });

  const prepare = (
    command: ChildProcess.Command,
  ): Effect.Effect<ChildProcess.Command, PlatformError.PlatformError> =>
    command._tag === "StandardCommand"
      ? prepareStandard(command)
      : Effect.map(Effect.all([prepare(command.left), prepare(command.right)]), ([left, right]) =>
          ChildProcess.pipeTo(left, right, command.options),
        );

  return ChildProcessSpawner.make(
    Effect.fn("NonBlockingSpawner.spawn")(function* (command) {
      const prepared = prepare(command);
      return yield* native.spawn(
        yield* (yield* InterruptiblePathChecks) ? Effect.interruptible(prepared) : prepared,
      );
    }),
  );
});

/**
 * On Linux with GNU `env`, replaces the provided `ChildProcessSpawner` with one that never
 * hands libuv a cwd or a PATH search; elsewhere it passes the provided one through.
 */
export const layer = Layer.effect(ChildProcessSpawner.ChildProcessSpawner, make);
