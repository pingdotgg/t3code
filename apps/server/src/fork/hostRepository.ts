/* oxlint-disable effecttsgo/node-builtin-import -- host bare git repository operations run outside Effect FileSystem */
/**
 * The host's own repository for a routed project (fork/adr/0006): bare, in the zone's home outside its projects, which
 * no VM can write. Its git runs as 2b's routed git does, hooks off and nothing of the project's, and takes the VM's work
 * as data only: its working tree captured from the reader's entries (vmWorkTree.ts), read by git itself only to list
 * what it ignores (hostCheckpoints.ts).
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { CALL_DEADLINE_MS } from "./hostGit.ts";
import { hostWorkRefusal } from "./vmScope.ts";
import { walkWorkTree, type WorkTreeBounds, type WorkTreeEntry } from "./vmWorkTree.ts";

/** Where the host's own repository for `project`, a real path, lives in the zone's `home`: named by the path's hash. */
export const hostRepositoryPath = (home: string, project: string) =>
  NodePath.join(
    home,
    ".invz",
    "repos",
    `${NodeCrypto.createHash("sha256").update(project).digest("hex")}.git`,
  );

// On git's command line for each call, over every config file: no hook, fsmonitor or program a config could name runs.
const HARDENED = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["gpg.program", "false"],
  ["protocol.ext.allow", "never"],
] as const;

/**
 * The environment of git in the host's own repository `gitDir`: told it, and no config but its own (no user's or system's,
 * so no hook one names runs). None of the caller's GIT_*: no config they carry (GIT_CONFIG_COUNT and its keys,
 * GIT_CONFIG_PARAMETERS), templates, protocols allowed or repository named elsewhere. Only what's set here.
 */
const environmentFor = (gitDir: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_DIR: gitDir,
  GIT_CEILING_DIRECTORIES: NodePath.dirname(gitDir),
});

// What the server keeps of a git call's output, whatever a VM has it print: its stdout, which it reads ids from, and
// its stderr, a refusal's reason. Past each, the rest is counted, not kept.
const STDOUT_KEPT = 1 << 20;
const STDERR_KEPT = 64 * 1024;

// The git `git` below spawns: as it is, or under a memory ceiling, which sh sets before it execs git ($0).
const GIT = "git";
// Its data (RLIMIT_DATA: heap and private mappings, not a shared one a tracer preloads) at $1 KiB, and the first process
// an OOM kill takes, not the server: 125 where either can't be set.
const CEILING =
  'echo 1000 > /proc/self/oom_score_adj && ulimit -d "$1" || exit 125; shift; exec "$0" "$@"';

/** A stream's chunks, kept up to `bound` bytes and counted past it. */
const keeper = (bound: number) => {
  const chunks: Array<Buffer> = [];
  let seen = 0;
  return {
    add: (chunk: Buffer) => {
      if (seen < bound) chunks.push(chunk.subarray(0, bound - seen));
      seen += chunk.length;
    },
    kept: () => Buffer.concat(chunks),
    dropped: () => Math.max(0, seen - bound),
  };
};

interface GitRun {
  readonly code: number | null;
  readonly pid: number | undefined;
  readonly stdout: Buffer;
  /** What git said on its stdout past `stdoutBytes`, counted, not kept. */
  readonly stdoutDropped: number;
  readonly stderr: string;
  /** What git said on its stderr past what's kept, counted, not kept. */
  readonly stderrDropped: number;
}

/**
 * `git args` in the host's own repository at `gitDir`, hardened, `input` its stdin, `env` over its own: what it did, its
 * stdout kept to `stdoutBytes`, its data memory to `memoryBytes` where it's given (Linux). Git leads a process group of
 * its own, so what it starts (a remote helper, the client.py that one runs) goes with it: interrupted, the group is
 * killed, and the call ends once every process holding git's output has.
 */
export const git = (
  gitDir: string,
  args: ReadonlyArray<string>,
  input?: Buffer,
  env: NodeJS.ProcessEnv = {},
  stdoutBytes = STDOUT_KEPT,
  memoryBytes?: number,
) =>
  Effect.callback<GitRun>((resume) => {
    const argv = [...HARDENED.flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...args];
    const child = NodeChildProcess.spawn(
      memoryBytes === undefined ? GIT : "/bin/sh",
      memoryBytes === undefined
        ? argv
        : ["-c", CEILING, GIT, String(Math.ceil(memoryBytes / 1024)), ...argv],
      {
        cwd: NodePath.dirname(gitDir),
        env: { ...environmentFor(gitDir), ...env },
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        detached: true,
      },
    );
    const out = keeper(stdoutBytes);
    const err = keeper(STDERR_KEPT);
    let ended = false;
    const waiting: Array<() => void> = [];
    const end = (run: GitRun) => {
      ended = true;
      for (const done of waiting.splice(0)) done();
      resume(Effect.succeed(run));
    };
    child.stdout?.on("data", out.add);
    child.stderr?.on("data", err.add);
    child.on("error", (error) =>
      end({
        code: null,
        pid: child.pid,
        stdout: Buffer.alloc(0),
        stdoutDropped: 0,
        stderr: String(error),
        stderrDropped: 0,
      }),
    );
    child.on("close", (code) =>
      end({
        code,
        pid: child.pid,
        stdout: out.kept(),
        stdoutDropped: out.dropped(),
        stderr:
          err.kept().toString("utf8") +
          (err.dropped() > 0 ? `\n… and ${err.dropped()} bytes more, not kept` : ""),
        stderrDropped: err.dropped(),
      }),
    );
    // A git that dies first closes its stdin: the error is the exit's to tell.
    child.stdin?.on("error", () => undefined);
    if (input !== undefined) child.stdin?.end(input);
    return Effect.callback<void>((done) => {
      try {
        signalProcessGroup(child.pid ?? 0, "SIGKILL");
      } catch {
        // Ended already, or never started: no process of its is left to kill.
      }
      if (ended) done(Effect.void);
      else waiting.push(() => done(Effect.void));
    });
  });

/** `git args` in the host's own repository at `gitDir`, as `git` runs it, within VcsProcess's deadline: none past it. */
const within = (gitDir: string, args: ReadonlyArray<string>, input?: Buffer) =>
  git(gitDir, args, input).pipe(Effect.timeoutOption(Duration.millis(CALL_DEADLINE_MS)));

/** The refusal a git past its deadline is, its group stopped: `timedOut`, the git command, for a caller's timeout. */
const late = (command: string, what: string) =>
  ({
    kind: "refused",
    reason: `${what}: git ${command} gave no answer within ${CALL_DEADLINE_MS} ms`,
    timedOut: command,
  }) as const;

/**
 * Why the folder at `path` can't be made `uid`'s alone, or null once it is: one already there is made 0700, and refused
 * where it's a link or another's.
 */
const madeFolder = (path: string, uid: number | undefined) => {
  try {
    NodeFS.mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = NodeFS.lstatSync(path);
    if (!stat.isDirectory())
      return `${path} isn't a folder of its own, but ${stat.isSymbolicLink() ? "a link" : "a file"}`;
    if (uid !== undefined && stat.uid !== uid) return `${path} isn't the user's`;
    if ((stat.mode & 0o777) !== 0o700) NodeFS.chmodSync(path, 0o700);
    return null;
  } catch (error) {
    return `${path} can't be made: ${String(error)}`;
  }
};

// What a host repository is made with: no hook, and every object it takes from a VM checked (fsck on fetch and transfer).
const SETTINGS = [
  ["core.hooksPath", "/dev/null"],
  ["transfer.fsckObjects", "true"],
  ["fetch.fsckObjects", "true"],
  ["receive.fsckObjects", "true"],
] as const;

// One setup of a host repository at a time: init and each config write take its config.lock, which another would find held.
const setups = new Map<string, Semaphore.Semaphore>();
const setupOf = (gitDir: string) => {
  const known = setups.get(gitDir);
  if (known !== undefined) return known;
  const made = Semaphore.makeUnsafe(1);
  setups.set(gitDir, made);
  return made;
};

/** Whether `gitDir` is made already, bare, in `format`, with SETTINGS: read, which takes no lock. */
const isMade = (gitDir: string, format: "sha1" | "sha256") =>
  Effect.map(
    within(gitDir, [
      "config",
      "--get-regexp",
      "^(core\\.bare|core\\.hookspath|transfer\\.fsckobjects|fetch\\.fsckobjects|receive\\.fsckobjects|extensions\\.objectformat)$",
    ]),
    (read) => {
      if (Option.isNone(read) || read.value.code !== 0) return false;
      const values = new Map(
        read.value.stdout
          .toString("utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]),
      );
      return (
        values.get("core.bare") === "true" &&
        (values.get("extensions.objectformat") ?? "sha1") === format &&
        SETTINGS.every(([key, value]) => values.get(key.toLowerCase()) === value)
      );
    },
  );

/**
 * The host's own repository at `gitDir`, made bare in `format` if it isn't there, with SETTINGS. Once made, nothing is
 * written to its config again. Its folder above is made the user's alone.
 */
export const makeHostRepository = Effect.fnUntraced(function* (
  gitDir: string,
  format: "sha1" | "sha256",
) {
  const unmade = madeFolder(NodePath.dirname(gitDir), yield* HostProcess.UserId);
  if (unmade !== null) return { kind: "refused", reason: unmade } as const;
  if (yield* isMade(gitDir, format)) return { kind: "made", gitDir } as const;
  return yield* setupOf(gitDir).withPermits(1)(
    Effect.gen(function* () {
      if (yield* isMade(gitDir, format)) return { kind: "made", gitDir } as const;
      // GIT_DIR names it: init makes it there.
      const making = yield* within(gitDir, [
        "init",
        "--quiet",
        "--bare",
        `--object-format=${format}`,
      ]);
      if (Option.isNone(making)) return late("init", `${gitDir} wasn't made`);
      const made = making.value;
      if (made.code !== 0) {
        return {
          kind: "refused",
          reason: `${gitDir} can't be made: ${made.stderr.trim()}`,
        } as const;
      }
      for (const [key, value] of SETTINGS) {
        const setting = yield* within(gitDir, ["config", key, value]);
        if (Option.isNone(setting)) return late("config", `${gitDir}'s ${key} wasn't set`);
        const set = setting.value;
        if (set.code !== 0) {
          return {
            kind: "refused",
            reason: `${gitDir}'s ${key} can't be set: ${set.stderr.trim()}`,
          } as const;
        }
      }
      return { kind: "made", gitDir } as const;
    }),
  );
});

/** `path` C-quoted, as fast-import takes any path: a newline, quote or backslash in a name stays what it is. */
const quoted = (path: string) =>
  `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;

/** How long a capture's walk, or its stream's build, runs before the event loop turns: a target, not a bound. */
export const SliceMillis = Context.Reference<number>("t3/fork/hostRepository/SliceMillis", {
  defaultValue: () => 10,
});

/** What a slice's time is read from (inSlices): the monotonic clock, but in tests one that counts its reads. */
export const SliceClock = Context.Reference<() => number>("t3/fork/hostRepository/SliceClock", {
  defaultValue: () => () => performance.now(),
});

/** A turn of the event loop: its timers and I/O run before this resumes. */
const turn = Effect.callback<void>((resume) => {
  const immediate = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(immediate));
});

/**
 * `steps` run to their end in slices, the event loop turning between them, so a large capture doesn't hold the server.
 * A slice ends at the first step to find SliceMillis spent, so one step runs whole: the longest, one folder's sort,
 * takes about 250 ms for 200,000 names, the walk's bound. Stopped early, they're ended by return(), which runs their
 * finally: a walk closes what it opened.
 */
const inSlices = <A>(steps: () => Iterator<void, A, void>) =>
  Effect.acquireUseRelease(
    Effect.sync(steps),
    (run) =>
      Effect.gen(function* () {
        const slice = yield* SliceMillis;
        const now = yield* SliceClock;
        for (;;) {
          const until = now() + slice;
          for (let step = run.next(); ; step = run.next()) {
            if (step.done) return step.value;
            if (now() >= until) break;
          }
          yield* turn;
        }
      }),
    (run) => Effect.sync(() => run.return?.()),
  );

/**
 * The fast-import stream that makes `ref` one commit holding `entries` alone, at `when` (seconds): a file as a blob,
 * 100755 where it's executable, and a link as a link (120000, its target the blob), never what it names. It ends by
 * asking for that commit (get-mark), which fast-import says on its stdout. In steps, for inSlices.
 */
function* fastImportStream(
  ref: string,
  entries: ReadonlyArray<WorkTreeEntry>,
  when: number,
): Generator<void, Buffer, void> {
  const parts: Array<Buffer> = [
    Buffer.from(
      `reset ${ref}\ncommit ${ref}\nmark :1\ncommitter invz <invz@localhost> ${when} +0000\ndata 0\n`,
    ),
  ];
  for (const entry of entries) {
    yield;
    const mode = entry.kind === "link" ? "120000" : entry.executable ? "100755" : "100644";
    const data = entry.kind === "link" ? entry.target : entry.content;
    parts.push(Buffer.from(`M ${mode} inline ${quoted(entry.path)}\ndata ${data.length}\n`), data);
    parts.push(Buffer.from("\n"));
  }
  parts.push(Buffer.from("get-mark :1\n"));
  // Buffer.concat's copy, a part at a time: every byte of the stream is one a part wrote.
  const stream = Buffer.allocUnsafe(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    yield;
    at += part.copy(stream, at);
  }
  return stream;
}

const REF = /^refs\/[A-Za-z0-9._/-]+$/;

/**
 * Over git's command line for a write a checkpoint relies on (its import, a copy of its ref): objects, a pack's index
 * (pack-metadata, which GitVcsDriver's own flags leave out) and refs synced before git ends, so a checkpoint reported
 * made outlives a crash. A pack whose index was lost can't be read.
 */
export const durableWrite = (platform: NodeJS.Platform) => [
  "-c",
  "core.fsync=objects,pack-metadata,reference",
  "-c",
  "core.fsyncMethod=fsync",
  ...(platform === "darwin" || platform === "win32" ? ["-c", "core.fsyncMethod=batch"] : []),
];

/**
 * `entries` imported into the host's own repository at `gitDir` as `ref`'s one commit, at `when` (seconds), replacing
 * what `ref` named: the commit fast-import wrote and its tree, never `ref` read back, which another capture to it may
 * have moved since; or why they weren't. The import goes to a ref of its own, and `ref` is moved to it only once its
 * tree is read: one that fails leaves `ref` as it was.
 */
export const importEntries = Effect.fnUntraced(function* (
  gitDir: string,
  ref: string,
  entries: ReadonlyArray<WorkTreeEntry>,
  when: number,
) {
  if (!REF.test(ref) || ref.includes("..")) {
    return { kind: "refused", reason: `${ref} isn't a ref a capture may write` } as const;
  }
  const durable = durableWrite(yield* HostProcess.Platform);
  const staged = `refs/invz/import/${NodeCrypto.randomUUID()}`;
  const stream = yield* inSlices(() => fastImportStream(staged, entries, when));
  return yield* Effect.gen(function* () {
    const importing = yield* within(
      gitDir,
      [...durable, "fast-import", "--quiet", "--force"],
      stream,
    );
    if (Option.isNone(importing)) return late("fast-import", `${ref} wasn't imported`);
    const done = importing.value;
    if (done.code !== 0) {
      // A fast-import that fails leaves its crash report in the repository, which nothing else removes.
      const report = NodePath.join(gitDir, `fast_import_crash_${done.pid}`);
      if (done.pid !== undefined) {
        yield* Effect.try({
          try: () => NodeFS.rmSync(report, { force: true }),
          catch: (cause) => String(cause),
        }).pipe(Effect.ignore);
      }
      return {
        kind: "refused",
        reason: `fast-import refused it: ${done.stderr.trim()}`,
      } as const;
    }
    const commit = done.stdout.toString("utf8").trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      return {
        kind: "refused",
        reason: `fast-import named no commit for ${ref}: ${commit}`,
      } as const;
    }
    const reading = yield* within(gitDir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${commit}^{tree}`,
    ]);
    if (Option.isNone(reading))
      return late("rev-parse", `${ref}'s tree, imported as ${commit}, wasn't read`);
    const tree = reading.value;
    if (tree.code !== 0) {
      return { kind: "refused", reason: `${ref} wasn't made: ${tree.stderr.trim()}` } as const;
    }
    const publishing = yield* within(gitDir, [...durable, "update-ref", ref, commit]);
    if (Option.isNone(publishing)) return late("update-ref", `${ref} wasn't moved to ${commit}`);
    if (publishing.value.code !== 0) {
      return {
        kind: "refused",
        reason: `${ref} wasn't moved to ${commit}: ${publishing.value.stderr.trim()}`,
      } as const;
    }
    return { kind: "imported", commit, tree: tree.stdout.toString("utf8").trim() } as const;
  }).pipe(
    // Its own ref goes, whatever became of the import, interrupted too, within the deadline: `ref` names its commit
    // where it was published.
    Effect.ensuring(within(gitDir, ["update-ref", "-d", staged])),
  );
});

// One capture into a host repository at a time: walks in slices would otherwise take turns with each other, each holding
// all a capture's bounds allow.
const captures = new Map<string, Semaphore.Semaphore>();
const captureOf = (gitDir: string) => {
  const known = captures.get(gitDir);
  if (known !== undefined) return known;
  const made = Semaphore.makeUnsafe(1);
  captures.set(gitDir, made);
  return made;
};

// The host repository whose capture turn the effect running holds (holdCaptureTurn): a capture there runs in it. A fiber
// forked inside that effect inherits it, so nothing on the held path may fork: a fiber outliving the effect would capture
// as though it held a turn already let go (hostRepository.test.ts scans the path for forks).
const HeldTurn = Context.Reference<string | null>("t3/fork/hostRepository/HeldTurn", {
  defaultValue: () => null,
});

/** `effect` in the capture turn of the host repository at `gitDir`, once it's had it: at once where it holds it. */
export const inCaptureTurn =
  (gitDir: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(HeldTurn, (held) =>
      held === gitDir ? effect : captureOf(gitDir).withPermits(1)(effect),
    );

/**
 * `effect` once it holds the capture turn of the host repository at `gitDir`, which it holds to its end, a capture there
 * running in it (inCaptureTurn). Waiting for the turn past `wait` fails with `busy()`, never a timeout of `effect`'s own,
 * and `effect` never starts.
 */
export const holdCaptureTurn =
  <B>(gitDir: string, wait: Duration.Input, busy: () => B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      captureOf(gitDir)
        .takeScoped(1)
        .pipe(
          Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.fail(busy()) }),
          Effect.andThen(Effect.provideService(effect, HeldTurn, gitDir)),
        ),
    );

/**
 * The working tree of `project` captured into the host's own repository at `gitDir` as `ref`'s one commit: read as data
 * (vmWorkTree.ts), then imported, so git never reads the project itself. Its commit, tree and what was skipped, or why
 * not. Captures into one host repository take turns, walk and import.
 */
export const captureWorkTree = Effect.fnUntraced(function* (input: {
  readonly gitDir: string;
  readonly project: string;
  readonly ref: string;
  readonly bounds: WorkTreeBounds;
  readonly platform: NodeJS.Platform;
  readonly when: number;
  readonly leaveOut?: (path: string, folder: boolean) => boolean;
}) {
  const held = yield* HeldTurn;
  // Never a second turn: two fibers each holding one could each wait on the other's.
  if (held !== null && held !== input.gitDir) {
    return {
      kind: "refused",
      reason: `a capture into ${input.gitDir} can't run in ${held}'s capture turn`,
    } as const;
  }
  return yield* inCaptureTurn(input.gitDir)(
    Effect.gen(function* () {
      const walk = yield* inSlices(() =>
        walkWorkTree(input.project, input.bounds, {
          platform: input.platform,
          ...(input.leaveOut === undefined ? {} : { leaveOut: input.leaveOut }),
        }),
      );
      if (walk.kind === "refused") return walk;
      const imported = yield* importEntries(input.gitDir, input.ref, walk.entries, input.when);
      if (imported.kind === "refused") return imported;
      return {
        kind: "captured",
        commit: imported.commit,
        tree: imported.tree,
        skipped: walk.skipped,
      } as const;
    }),
  );
});

// Over git's command line for a fetch from a VM: its helper the one protocol, and nothing a VM could send that the host
// would follow elsewhere (a bundle's URI, a submodule, a packfile URI), every object checked.
export const FETCH = [
  ["protocol.allow", "never"],
  ["protocol.invz.allow", "always"],
  ["transfer.bundleURI", "false"],
  ["fetch.uriprotocols", ""],
  ["fetch.recurseSubmodules", "false"],
  ["transfer.fsckObjects", "true"],
  ["fetch.fsckObjects", "true"],
] as const;

/**
 * The VM's branches and HEAD fetched into the host's own repository at `gitDir` (refs/invz/vm/), through
 * `invz::<project>` alone: git-remote-invz in `helpers`, which runs client.py with the route file `routeFile`.
 */
export const fetchFromVm = Effect.fnUntraced(function* (input: {
  readonly gitDir: string;
  readonly project: string;
  readonly routeFile: string;
  readonly helpers: string;
  /** How long it may take: past it, git and every process it started are killed. */
  readonly deadline: Duration.Input;
  /** The most the VM may send: git-remote-invz cuts its stream past it, git having no bound of its own. */
  readonly maxBytes: number;
}) {
  const deadline = Duration.fromInputUnsafe(input.deadline);
  const run = yield* git(
    input.gitDir,
    [
      ...FETCH.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      // The VM's refs as one fetch: all of them updated or none, and none left that it no longer has.
      "--atomic",
      "--prune",
      `invz::${input.project}`,
      "+refs/heads/*:refs/invz/vm/heads/*",
      // HEAD where it's born: as a pattern it matches HEAD alone (upload-pack advertises HEAD and refs/ alone), and
      // nothing where HEAD is unborn, which a fetch of HEAD itself fails on, heads and all.
      "+HEAD*:refs/invz/vm/HEAD*",
    ],
    undefined,
    {
      PATH: [input.helpers, (yield* HostProcess.Environment).PATH ?? "/usr/bin:/bin"].join(
        NodePath.delimiter,
      ),
      INVAPP_VM_ROUTE: input.routeFile,
      INVAPP_VM_FETCH_MAX: String(input.maxBytes),
    },
  ).pipe(Effect.timeoutOption(deadline));
  if (Option.isNone(run)) {
    return {
      kind: "refused",
      reason: `the VM's commits weren't fetched within ${Duration.toMillis(deadline)} ms`,
    } as const;
  }
  const fetched = run.value;
  if (fetched.code !== 0) {
    return {
      kind: "refused",
      reason: `the VM's commits weren't fetched: ${fetched.stderr.trim()}`,
    } as const;
  }
  return { kind: "fetched" } as const;
});

// Over git's command line for a fetch from the archive, a path: the file transport alone, the rest as a fetch from a VM.
const ARCHIVE_FETCH = [
  ...FETCH.filter(([key]) => key !== "protocol.invz.allow"),
  ["protocol.file.allow", "always"],
] as const;

/**
 * `ref` from the host's own repository at `gitDir` (the archive, once the project is unrouted: fork/adr/0006) fetched
 * into `project`'s own repository as the same ref, by path, hardened as a fetch from a VM is, every object checked: so a
 * restore of it, staged too, runs there as T3's does in any project, and leaves a repository git can commit in. Refused
 * while the zone's route file routes the project, or can't say it doesn't: its `.git` is then the VM's.
 */
export const fetchFromArchive = Effect.fnUntraced(function* (input: {
  readonly gitDir: string;
  readonly project: string;
  readonly ref: string;
  readonly deadline: Duration.Input;
}) {
  if (!REF.test(input.ref) || input.ref.includes("..")) {
    return { kind: "refused", reason: `${input.ref} isn't a ref the archive gives` } as const;
  }
  const routed = yield* hostWorkRefusal(input.project);
  if (routed !== null) {
    return {
      kind: "refused",
      reason: `nothing is fetched from the archive into ${input.project} while it may be routed: ${routed}`,
    } as const;
  }
  const deadline = Duration.fromInputUnsafe(input.deadline);
  const run = yield* git(
    NodePath.join(input.project, ".git"),
    [
      ...ARCHIVE_FETCH.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      input.gitDir,
      `+${input.ref}:${input.ref}`,
    ],
    undefined,
    // Over any config's protocol.<name>.allow, which the project's own may set and its command line's
    // protocol.allow, a default, doesn't: the file transport alone, wherever a rewrite sends it.
    { GIT_ALLOW_PROTOCOL: "file" },
  ).pipe(Effect.timeoutOption(deadline));
  if (Option.isNone(run)) {
    return {
      kind: "refused",
      reason: `${input.ref} wasn't fetched from the archive within ${Duration.toMillis(deadline)} ms`,
    } as const;
  }
  if (run.value.code !== 0) {
    return {
      kind: "refused",
      reason: `${input.ref} wasn't fetched from the archive: ${run.value.stderr.trim()}`,
    } as const;
  }
  return { kind: "fetched" } as const;
});
