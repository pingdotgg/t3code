// @effect-diagnostics nodeBuiltinImport:off - The launcher contract requires SHA-256 and positional reads with O_NOFOLLOW.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ForkUpdaterError,
  ForkUpdaterStaged,
  type ForkUpdaterRestartInput,
  type ForkUpdaterState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { ForkUpdaterConfig } from "./forkUpdaterConfig.ts";

export const sameStaged = Schema.toEquivalence(Schema.NullOr(ForkUpdaterStaged));
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ForkUpdaterStaged));
const readSnapshot = Effect.fnUntraced(function* (fs: FileSystem.FileSystem) {
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const path = env.T3_FORK_UPDATE_STAGED ?? `${home}/.t3/fork-update-staged.json`;
  // Read a bounded snapshot from one descriptor; the runner replaces, never appends.
  const raw = yield* Effect.gen(function* () {
    const file = yield* fs.open(path);
    const stat = yield* file.stat;
    if (stat.type !== "File" || stat.size <= 0n || stat.size > 1024n * 1024n) return "";
    const bytes = yield* file.readAlloc(Number(stat.size));
    return Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "";
  }).pipe(
    Effect.scoped,
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
  return raw === null ? null : yield* decode(raw);
});

async function logTail(launcher: string, runId: string, reported: string) {
  const logs = NodePath.join(await NodeFSP.realpath(NodePath.dirname(launcher)), "logs");
  const expected = NodePath.join(logs, `${runId}.log`);
  if (expected !== reported || (await NodeFSP.realpath(logs)) !== logs) return undefined;
  const file = await NodeFSP.open(
    expected,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return undefined;
    const size = Math.min(stat.size, 8192);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, stat.size - size);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

const digest = (main: string, branches: Record<string, string>) => {
  const hash = NodeCrypto.createHash("sha256").update(`main ${main}\n`);
  for (const branch of Object.keys(branches)
    .filter((b) => b.startsWith("fork/") && b !== "fork/live")
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    hash.update(`${branch} ${branches[branch]}\n`);
  }
  return hash.digest("hex");
};

// Called under the service semaphore. A detached spawn can return before the runner
// claims its lock and publishes; suppress duplicate polls and double clicks in that gap.
export function stagedController(
  fs: FileSystem.FileSystem,
  spawnerOpt: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  git: (cwd: string, args: string[]) => Effect.Effect<string | null>,
) {
  let pending: { key: string; before: ForkUpdaterStaged | null; at: number } | undefined;
  let busyObservation: { snapshot: ForkUpdaterStaged; at: number } | undefined;
  let unknownFetch: { runId: string; candidate: string } | undefined;
  return Effect.fnUntraced(function* (
    config: ForkUpdaterConfig,
    state: ForkUpdaterState,
    input?: ForkUpdaterRestartInput,
  ): Effect.fn.Return<ForkUpdaterState, ForkUpdaterError> {
    const base: ForkUpdaterState = { ...state, phase: "idle", progress: null, error: null };
    const fail = (reason: string) =>
      Effect.fail(new ForkUpdaterError({ operation: "restart", cause: reason }));
    const problem = (error: string) => ({ ...base, phase: "error" as const, error });
    const launcher = config.stagedUpdaterPath;
    if (
      !launcher ||
      !NodePath.isAbsolute(launcher) ||
      Option.isNone(spawnerOpt) ||
      !base.repoDir ||
      !state.enabled
    )
      return problem("Staged updater configuration is unavailable");
    const snapshot = yield* readSnapshot(fs).pipe(Effect.option);
    if (Option.isNone(snapshot)) return problem("Invalid staged updater status");
    const status = snapshot.value;
    const refs = yield* git(base.repoDir, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads/main",
      "refs/heads/fork/",
      "refs/remotes/upstream/main",
    ]);
    if (!refs) return problem("Staged updater branch tips are unavailable");
    const entries: Record<string, string> = {};
    for (const line of refs.split("\n")) {
      const [ref, sha] = line.split(" ");
      if (!ref || !sha) return problem("Invalid staged updater branch tip");
      entries[ref] = sha;
    }
    const localMain = entries["refs/heads/main"],
      upstream = entries["refs/remotes/upstream/main"];
    if (!localMain) return problem("Missing local main branch");
    const local =
      !upstream ||
      (localMain !== upstream &&
        (yield* git(base.repoDir, ["merge-base", localMain, upstream])) === upstream);
    const tips = Object.fromEntries(
      Object.entries(entries).map(([k, v]) => [k.replace(/^refs\/heads\//, ""), v]),
    );
    const candidate = digest(local ? localMain : (upstream ?? localMain), tips);
    const installed = config.branches.main && digest(config.branches.main, config.branches);
    const unknown = status?.candidate === "0".repeat(64);
    if (unknown && !(status.status === "failed" && status.stage === "fetch"))
      return problem("Invalid staged updater candidate");
    if (!unknown) unknownFetch = undefined;
    else if (unknownFetch?.runId !== status.runId)
      unknownFetch = { runId: status.runId, candidate };
    const same =
      status?.candidate === candidate || (unknown && unknownFetch?.candidate === candidate);
    const busy = status?.status === "preparing" || status?.status === "installing";
    const visible = status && (busy || same) && status.status !== "installed";
    const next = visible
      ? {
          ...base,
          staged: {
            ...status,
            logTail: yield* Effect.promise(() =>
              logTail(launcher, status.runId, status.logPath).catch(() => undefined),
            ),
          },
        }
      : base;
    const before = status;
    const now = yield* Clock.currentTimeMillis;
    if (!busy) busyObservation = undefined;
    else if (!busyObservation || !sameStaged(busyObservation.snapshot, status))
      busyObservation = { snapshot: status, at: now };
    if (
      pending &&
      (pending.key !== candidate ||
        !sameStaged(pending.before, before) ||
        now - pending.at >= 60_000)
    )
      pending = undefined;
    let args: string[];
    if (input) {
      if (!status || !same || status.runId !== input.runId || !input.stagedAction || busy)
        return yield* fail("Stale staged updater action");
      if (input.stagedAction === "install" && status.status === "ready")
        args = ["--install-staged", status.runId];
      else if (
        input.stagedAction === "retry" &&
        (status.status === "failed" || status.status === "conflict")
      )
        args = ["--prepare", ...(local ? ["--local"] : []), "--retry"];
      else return yield* fail("Action not allowed for staged updater status");
    } else {
      if (busyObservation) {
        // The runner lock makes this a no-op during a healthy long-running stage.
        // After a crash, the same command resumes preparation or reconciles the swap.
        if (now - busyObservation.at < 5 * 60_000) return next;
        busyObservation.at = now;
      } else if (candidate === installed || (same && status?.status !== "installed")) return next;
      args = ["--prepare", ...(local ? ["--local"] : [])];
    }
    if (pending) return next;
    const command = ChildProcess.make(launcher, args, {
      cwd: base.repoDir,
      detached: true,
      shell: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      extendEnv: true,
      env: {
        T3_FORK_EXPECTED_CANDIDATE: candidate,
        T3_FORK_RETRY_RUN_ID: input?.stagedAction === "retry" ? input.runId : undefined,
      },
    });
    const error = yield* spawnerOpt.value.spawn(command).pipe(
      Effect.flatMap((p) => p.unref),
      Effect.scoped,
      Effect.match({ onFailure: (e) => e.message, onSuccess: () => null }),
    );
    if (error) return problem(`Staged updater failed to start: ${error}`);
    pending = { key: candidate, before, at: now };
    return next;
  });
}
