// oxlint-disable effecttsgo/node-builtin-import -- Effect has no free-space or machine-size query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class DiskHeadroomReadError extends Schema.TaggedError<DiskHeadroomReadError>()(
  "DiskHeadroomReadError",
  { operation: Schema.Literals(["statfs", "readFile"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Disk headroom ${this.operation} failed.`;
  }
}

/** Only a box's preparation names its host for usage. */
const onCloudBox = Effect.map(HostProcess.Environment, (environment) =>
  Boolean(environment.T3CODE_USAGE_HOST_ID?.trim()),
);

/**
 * Below this much free space an agent is told to clean up after itself. A cloud box warns early
 * enough that one turn installing dependencies into several worktrees still has room to stop; a
 * user's own machine only when it is nearly full.
 */
const lowDiskBytes = (box: boolean) => (box ? 10 : 2) * 1024 ** 3;

const sizeLabel = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.max(0, Math.floor(bytes / 1024 ** 2))} MB`;

/** What an agent is told when its working directory's disk is running low; empty otherwise. */
export function lowDiskNote(freeBytes: number, box: boolean): string {
  if (freeBytes >= lowDiskBytes(box)) return "";
  return `Note: this machine's disk is running low, with ${sizeLabel(freeBytes)} free. Remove worktrees, dependency installs and build outputs you created and no longer need before installing or writing more; a full disk stops this chat from saving its work.`;
}

/** The note for `cwd`'s disk, or empty when it has room or cannot be read. */
export const lowDiskNoteFor = Effect.fn("DiskHeadroom.lowDiskNoteFor")(function* (
  cwd: string | null | undefined,
): Effect.fn.Return<string> {
  if (!cwd) return "";
  const box = yield* onCloudBox;
  return yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(cwd),
    catch: (cause) => new DiskHeadroomReadError({ operation: "statfs", cause }),
  }).pipe(
    Effect.map((stats) => lowDiskNote(stats.bavail * stats.bsize, box)),
    Effect.orElseSucceed(() => ""),
  );
});

export interface CloudMachine {
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  /** Whether `t3 fork-exec` can run a command in a copy of this machine. */
  readonly forkExec: boolean;
  /** Whether this agent can call t3_fork_run. */
  readonly forkRun: boolean;
  /** The log a reopen whose project setup failed left, and its first line. */
  readonly setupFailure?: { readonly log: string; readonly summary: string } | undefined;
}

const roundedGb = (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`;

/** What an agent on a cloud box is told about where heavy work belongs. */
export function cloudMachineNote(machine: CloudMachine): string {
  return [
    `Note: you are on a cloud machine used only by this chat (${machine.cpus} CPUs, ${roundedGb(machine.memoryBytes)} RAM, ${roundedGb(machine.diskBytes)} disk).`,
    machine.forkExec
      ? "Run whole-repo checks, full test suites and builds as `t3 fork-exec -- <command>`: the command runs in a throwaway copy of this machine with your uncommitted changes, and its output and exit code come back here while this machine stays fast. Don't create extra worktrees and installs here."
      : "",
    machine.forkExec && machine.forkRun
      ? "To run several such jobs at once (test shards, eval replays), use t3_fork_run; their outputs go to S3 under outputsUri."
      : "",
    "Keep large results in S3, not on this disk.",
    "Remove worktrees, installs and /tmp data you created once you no longer need them.",
    machine.setupFailure
      ? `This machine's project setup failed when it was last prepared (${machine.setupFailure.summary}), so dependencies or services it sets up may be missing. The failed commands and their output are in ${machine.setupFailure.log}; fix the cause and rerun them.`
      : "",
  ]
    .filter((sentence) => sentence !== "")
    .join(" ");
}

/** The native threads each live provider session has told, forgotten with the session. */
const toldBySession = new WeakMap<object, Set<string>>();

/**
 * The cloud machine note, sent on the first turn of each provider session for a native thread,
 * including after a wake, restart or account switch, since a chat that lost it to compaction would
 * otherwise never hear it. Forks copy only Linux machines, so a Mac box's agents are not pointed at
 * them. Only a box's top-level chats reach t3_fork_run, and only when their provider exposes MCP tools.
 */
export const cloudMachineNoteFor = Effect.fn("DiskHeadroom.cloudMachineNoteFor")(function* (input: {
  readonly cwd: string | null | undefined;
  readonly subagent: boolean;
  readonly mcpTools: boolean;
  readonly session: object;
  readonly nativeThreadId: string;
}): Effect.fn.Return<string> {
  if (!input.cwd || !(yield* onCloudBox)) return "";
  const told = toldBySession.get(input.session) ?? new Set<string>();
  if (told.has(input.nativeThreadId)) return "";
  toldBySession.set(input.session, told.add(input.nativeThreadId));
  const forkExec = (yield* HostProcess.Platform) === "linux";
  const forkRun = input.mcpTools && !input.subagent;
  const t3home = (yield* HostProcess.Environment).T3CODE_HOME;
  // Written by the box's preparation when a reopen's project setup fails, removed when it passes.
  const log = t3home ? NodePath.join(t3home, "setup-failure.log") : undefined;
  const setupFailure = log
    ? yield* Effect.tryPromise({
        try: () => NodeFSP.readFile(log, "utf8"),
        catch: (cause) => new DiskHeadroomReadError({ operation: "readFile", cause }),
      }).pipe(
        Effect.map((text) => {
          const line = text.split("\n", 1)[0]!;
          return { log, summary: line.length > 200 ? `${line.slice(0, 199)}…` : line };
        }),
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  const cwd = input.cwd;
  return yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(cwd),
    catch: (cause) => new DiskHeadroomReadError({ operation: "statfs", cause }),
  }).pipe(
    Effect.map((stats) =>
      cloudMachineNote({
        cpus: NodeOS.availableParallelism(),
        memoryBytes: NodeOS.totalmem(),
        diskBytes: stats.blocks * stats.bsize,
        forkExec,
        forkRun,
        setupFailure,
      }),
    ),
    Effect.orElseSucceed(() => ""),
  );
});

/** Written under T3 home by a Mac chat's save that would carry more than its limit. */
const SaveFailure = Schema.Struct({
  limit: Schema.Finite,
  largest: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Finite })),
});
type SaveFailure = typeof SaveFailure.Type;
const decodeSaveFailure = Schema.decodeUnknownEffect(Schema.fromJsonString(SaveFailure));

/** What an agent is told when its chat's work no longer fits in a save. */
function saveFailureNote(failure: SaveFailure): string {
  const largest = failure.largest.map(({ path, bytes }) => `${path} (${sizeLabel(bytes)})`);
  return `Note: this chat's work no longer fits in a save off this machine, which holds at most ${sizeLabel(failure.limit)}. The largest saved paths are ${largest.join(", ")}. Delete what you no longer need or move it to S3; dependency installs and build outputs in a checkout's ignored directories are not saved. Until a save fits, work since the last one is lost when this machine is replaced.`;
}

/** Per native thread, the paths it was last told about, so each thread hears of a change once. */
const toldSaveFailure = new Map<string, string>();

/** The save failure note for a native thread not yet told of these paths; empty otherwise. */
export const saveFailureNoteFor = Effect.fn("DiskHeadroom.saveFailureNoteFor")(function* (
  nativeThreadId: string,
): Effect.fn.Return<string> {
  const t3home = (yield* HostProcess.Environment).T3CODE_HOME;
  if (!t3home || !(yield* onCloudBox)) return "";
  const failure = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(NodePath.join(t3home, "save-failure.json"), "utf8"),
    catch: (cause) => new DiskHeadroomReadError({ operation: "readFile", cause }),
  }).pipe(
    Effect.flatMap(decodeSaveFailure),
    Effect.orElseSucceed(() => null),
  );
  if (failure === null) {
    toldSaveFailure.delete(nativeThreadId);
    return "";
  }
  const paths = failure.largest.map(({ path }) => path).join("\n");
  if (toldSaveFailure.get(nativeThreadId) === paths) return "";
  toldSaveFailure.set(nativeThreadId, paths);
  return saveFailureNote(failure);
});
