import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import * as ManagedWorkspaceSlots from "./ManagedWorkspaceSlots.ts";

const FilePath = Schema.String;
const ByteCount = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const FileKind = Schema.Literals(["file", "directory", "symlink", "other"]);
const FileErrorKind = Schema.Literals([
  "invalid_path",
  "permission_denied",
  "already_exists",
  "not_a_directory",
  "is_a_directory",
  "directory_not_empty",
  "too_large",
  "invalid_request",
  "io",
  "unknown_checkpoint",
  "unknown_watch",
]);

export const WorkspaceFileStat = Schema.Struct({
  path: FilePath,
  name: Schema.String,
  kind: FileKind,
  size: ByteCount,
  mode: Schema.optional(ByteCount),
  modified_unix_ms: Schema.optional(ByteCount),
  symlink_target: Schema.optional(Schema.String),
});
export type WorkspaceFileStat = typeof WorkspaceFileStat.Type;

const FileOperation = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("list"),
    path: FilePath,
    recursive: Schema.optional(Schema.Boolean),
    max_entries: Schema.optional(ByteCount),
  }),
  Schema.Struct({ op: Schema.Literal("stat"), path: FilePath }),
  Schema.Struct({
    op: Schema.Literal("read"),
    path: FilePath,
    offset: Schema.optional(ByteCount),
    length: Schema.optional(ByteCount),
    max_bytes: Schema.optional(ByteCount),
  }),
  Schema.Struct({
    op: Schema.Literal("write"),
    path: FilePath,
    data: Schema.String,
    offset: Schema.optional(ByteCount),
    truncate: Schema.optional(Schema.Boolean),
    mode: Schema.optional(ByteCount),
    create_parents: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("search"),
    path: FilePath,
    glob: Schema.optional(Schema.String),
    pattern: Schema.optional(Schema.String),
    regex: Schema.optional(Schema.Boolean),
    case_insensitive: Schema.optional(Schema.Boolean),
    max_results: Schema.optional(ByteCount),
    max_file_bytes: Schema.optional(ByteCount),
  }),
]);
export type WorkspaceFileOp = typeof FileOperation.Type;

const FileReply = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal("listing"),
    entries: Schema.Array(WorkspaceFileStat),
    truncated: Schema.Boolean,
  }),
  Schema.Struct({ outcome: Schema.Literal("stat"), stat: WorkspaceFileStat }),
  Schema.Struct({
    outcome: Schema.Literal("content"),
    data: Schema.String,
    offset: ByteCount,
    total_size: ByteCount,
    eof: Schema.Boolean,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({ outcome: Schema.Literal("written"), bytes: ByteCount, size: ByteCount }),
  Schema.Struct({
    outcome: Schema.Literal("search_results"),
    matches: Schema.Array(
      Schema.Struct({
        path: FilePath,
        line: Schema.optional(ByteCount),
        text: Schema.optional(Schema.String),
      }),
    ),
    truncated: Schema.Boolean,
    skipped: Schema.Array(
      Schema.Struct({ path: FilePath, kind: FileErrorKind, message: Schema.String }),
    ),
    files_scanned: ByteCount,
  }),
  Schema.Struct({ outcome: Schema.Literal("not_found"), path: FilePath }),
  Schema.Struct({ outcome: Schema.Literal("failed"), kind: FileErrorKind, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("unsupported"), message: Schema.String }),
]);
export type WorkspaceFileReply = typeof FileReply.Type;

const encodeFileOperation = Schema.encodeEffect(Schema.fromJsonString(FileOperation));
const decodeFileReply = Schema.decodeUnknownEffect(Schema.fromJsonString(FileReply));
const decodeExitReceipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ exit_code: ByteCount })),
);

export class ManagedGuestWorkspaceError extends Schema.TaggedError<ManagedGuestWorkspaceError>()(
  "ManagedGuestWorkspaceError",
  {
    stage: Schema.Literals(["custody", "file", "git"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.stage) {
      case "custody":
        return "The thread does not have an accessible managed guest workspace.";
      case "file":
        return "The operation failed in the managed guest workspace.";
      case "git":
        return "The Git process could not complete in the managed guest workspace.";
    }
  }
}

export interface GuestWorkspace {
  readonly workspaceRoot: string;
  readonly gitRelay?: ManagedWorkspaceSlots.GuestGitRelay | undefined;
  readonly fileOp: (
    operation: WorkspaceFileOp,
  ) => Effect.Effect<WorkspaceFileReply, ManagedGuestWorkspaceError>;
  readonly git: (
    input: GuestGitRequest,
  ) => Effect.Effect<GuestGitResult, ManagedGuestWorkspaceError>;
  readonly gitScript?: (
    input: GuestGitRequest & { readonly script: string },
  ) => Effect.Effect<GuestGitResult, ManagedGuestWorkspaceError>;
}

export type GuestGitRequest = Pick<
  ProcessRunner.ProcessRunInput,
  "args" | "stdin" | "maxOutputBytes" | "outputMode" | "truncatedMarker" | "onStdoutChunk"
> & {
  readonly timeoutMs?: number | undefined;
  readonly relay?: keyof ManagedWorkspaceSlots.GuestGitRelay | undefined;
};

export type GuestGitResult = ProcessRunner.ProcessRunOutput & {
  readonly code: NonNullable<ProcessRunner.ProcessRunOutput["code"]>;
};

export class ManagedGuestWorkspace extends Context.Service<
  ManagedGuestWorkspace,
  {
    readonly resolve: (input: {
      readonly threadId: ThreadId;
      readonly cwd?: string | undefined;
    }) => Effect.Effect<GuestWorkspace | null, ManagedGuestWorkspaceError>;
  }
>()("t3/workspace/ManagedGuestWorkspace") {}

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const slots = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runCli = Effect.fnUntraced(function* (
    guest: ManagedWorkspaceSlots.GuestLaunch,
    input: Omit<ProcessRunner.ProcessRunInput, "command" | "cwd" | "env" | "extendEnv">,
  ) {
    const environment = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    return yield* processRunner.run({
      ...input,
      command: guest.binary,
      args: ["--profile", guest.profile, ...input.args],
      cwd: guest.hostCwd,
      env: {
        HOME: home,
        SANDBOX_API_KEY: environment.SANDBOX_API_KEY,
        SANDBOX_CLI_CONFIG_HOME: environment.SANDBOX_CLI_CONFIG_HOME,
        XDG_CONFIG_HOME: environment.XDG_CONFIG_HOME,
      },
      extendEnv: false,
    });
  });

  const resolve = Effect.fn("ManagedGuestWorkspace.resolve")(function* (input: {
    readonly threadId: ThreadId;
    readonly cwd?: string | undefined;
  }) {
    const current = slots
      .resolveGuestOperation(input)
      .pipe(
        Effect.mapError((cause) => new ManagedGuestWorkspaceError({ stage: "custody", cause })),
      );
    const initial = yield* current;
    if (initial === null) return null;
    const currentGuest = Effect.gen(function* () {
      const guest = yield* current;
      if (guest === null || guest.leaseId !== initial.leaseId) {
        return yield* new ManagedGuestWorkspaceError({ stage: "custody" });
      }
      return guest;
    });
    const fileOp = Effect.fn("ManagedGuestWorkspace.fileOp")(function* (
      operation: WorkspaceFileOp,
    ) {
      const guest = yield* currentGuest;
      const fileError = (cause: unknown) =>
        new ManagedGuestWorkspaceError({ stage: "file", cause });
      const stdin = yield* encodeFileOperation(operation).pipe(Effect.mapError(fileError));
      const result = yield* runCli(guest, {
        args: ["fs", "workspace-op", guest.leaseId],
        stdin,
        maxOutputBytes: 2 * 1024 * 1024,
      }).pipe(Effect.mapError(fileError));
      if (result.code !== 0 || result.stdoutInvalidUtf8) {
        return yield* new ManagedGuestWorkspaceError({ stage: "file" });
      }
      return yield* decodeFileReply(result.stdout).pipe(Effect.mapError(fileError));
    });
    const runGit = Effect.fn("ManagedGuestWorkspace.runGit")(function* (
      input: GuestGitRequest & { readonly script?: string },
    ) {
      const guest = yield* currentGuest;
      if (
        guest.gitCommand === undefined ||
        (input.relay !== undefined && guest.gitRelay?.[input.relay] !== true)
      )
        return yield* new ManagedGuestWorkspaceError({ stage: "git" });
      const command = guest.gitCommand;
      const gitError = (cause: unknown) => new ManagedGuestWorkspaceError({ stage: "git", cause });
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const tmp = yield* fs
            .makeTempDirectoryScoped({ prefix: "t3-guest-git-" })
            .pipe(Effect.mapError(gitError));
          const receipt = path.join(tmp, "exit.json");
          const { args, script, stdin, relay, timeoutMs = 30_000, ...output } = input;
          const gitSettings = [
            "safe.directory=/workspace",
            "core.fsmonitor=false",
            "core.hooksPath=/dev/null",
          ];
          const gitArgs = gitSettings.flatMap((setting) => ["-c", setting]);
          const result = yield* runCli(guest, {
            ...output,
            args: [
              "exec",
              guest.leaseId,
              "--stdio",
              "--exit-receipt",
              receipt,
              "--cwd",
              guest.guestCwd,
              "--timeout",
              String(Math.max(1, Math.ceil(timeoutMs / 1000))),
              "--env",
              "LC_ALL=C",
              "--env",
              "GIT_OPTIONAL_LOCKS=1",
              "--env",
              "GIT_TERMINAL_PROMPT=0",
              ...(relay === undefined
                ? []
                : [
                    "--env",
                    "GIT_ALLOW_PROTOCOL=http",
                    "--env",
                    "GIT_CONFIG_NOSYSTEM=1",
                    "--env",
                    "GIT_CONFIG_GLOBAL=/dev/null",
                  ]),
              "--",
              ...(script === undefined
                ? [command, ...gitArgs, ...args]
                : [
                    "/bin/sh",
                    "-c",
                    "git_command=$1; shift\n" +
                      'git() { "$git_command" ' +
                      gitArgs.join(" ") +
                      ' "$@"; }\n' +
                      script,
                    "t3-guest-git",
                    command,
                    ...args,
                  ]),
            ],
            stdin: stdin ?? "",
            timeout: timeoutMs,
          }).pipe(Effect.mapError(gitError));
          const recorded = yield* fs
            .readFileString(receipt)
            .pipe(Effect.flatMap(decodeExitReceipt), Effect.mapError(gitError));
          if (result.code === null || result.code !== recorded.exit_code) {
            return yield* new ManagedGuestWorkspaceError({ stage: "git" });
          }
          return { ...result, code: result.code } satisfies GuestGitResult;
        }),
      );
    });
    return {
      workspaceRoot: initial.workspaceRoot,
      ...(initial.gitRelay === undefined ? {} : { gitRelay: initial.gitRelay }),
      fileOp,
      git: runGit,
      gitScript: runGit,
    } satisfies GuestWorkspace;
  });

  return ManagedGuestWorkspace.of({ resolve });
});

export const layer = Layer.effect(ManagedGuestWorkspace, make).pipe(
  Layer.provide(Layer.merge(ProcessRunner.layer, ManagedWorkspaceSlots.layer)),
);
