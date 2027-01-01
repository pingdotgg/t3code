import { WS_METHODS } from "@t3tools/contracts/rpc";
import { graphemePrefix } from "@t3tools/shared/graphemes";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  MessageId,
  NonBlankString,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadPullRequest,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListRow,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadStatus,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProjectTrackedFolders } from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerConfig from "../config.ts";
import { mcpToolSession, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import { CLI_CLIENT_NAME } from "../mcp/McpInvocationContext.ts";
import { isNativeMaintenanceCommand } from "../orchestration-v2/CommandPolicy.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { formatServiceRpcCause, isServiceRpcError, withServiceRpc } from "./serviceRpc.ts";

/**
 * Short enough that a run which stops to ask the user something is noticed
 * soon, since `t3_thread_wait` only returns on a terminal run.
 */
const WAIT_SLICE_MS = 15_000;
const WAKE_GRACE_MS = 10_000;
const WAKE_POLL_MS = 500;
const TERMINAL_RUN_STATUSES = new Set<OrchestratorMcpThreadRun["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const READ_PAGE_LIMIT = 100;
const READ_ITEM_MAX_CHARS = 20_000;
const TITLE_MAX_CHARS = 80;

export class ThreadServerNotRunningError extends Schema.TaggedError<ThreadServerNotRunningError>()(
  "ThreadServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running T3 Code server uses ${this.baseDir}. Start T3 Code, then retry.`;
  }
}

export class ThreadServerUnreachableError extends Schema.TaggedError<ThreadServerUnreachableError>()(
  "ThreadServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not reach the T3 Code server at ${this.origin}.${reason}`;
  }
}

export class ThreadToolFailedError extends Schema.TaggedError<ThreadToolFailedError>()(
  "ThreadToolFailedError",
  { tool: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

/** The server answered that it has no such tool: it predates the tool, or hides it from this session. */
class ThreadToolMissingError extends Schema.TaggedError<ThreadToolMissingError>()(
  "ThreadToolMissingError",
  { tool: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `This T3 Code server has no ${this.tool} tool. Update T3 Code, then retry.`;
  }
}

export class ThreadUsageError extends Schema.TaggedError<ThreadUsageError>()("ThreadUsageError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export class ThreadProjectNotFoundError extends Schema.TaggedError<ThreadProjectNotFoundError>()(
  "ThreadProjectNotFoundError",
  { identifier: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No T3 Code project matches '${this.identifier}'. Pass a project id or a path inside a project.`;
  }
}

/** Exit code 2 lets a script tell "needs a human" apart from a failed run. */
export class ThreadNeedsInputError extends Schema.TaggedError<ThreadNeedsInputError>()(
  "ThreadNeedsInputError",
  { threadId: ThreadId },
) {
  override readonly [Runtime.errorReported] = false;
  override readonly [Runtime.errorExitCode] = 2;

  override get message(): string {
    return `Thread ${this.threadId} is waiting for an answer. Open it in T3 Code to respond.`;
  }
}

export class ThreadRunEndedError extends Schema.TaggedError<ThreadRunEndedError>()(
  "ThreadRunEndedError",
  { threadId: ThreadId, status: Schema.String, error: Schema.optional(Schema.String) },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.error === undefined ? "." : `: ${this.error}`;
    return `Thread ${this.threadId} stopped with status ${this.status}${reason}`;
  }
}

const ThreadCliError = Schema.Union([
  ThreadServerNotRunningError,
  ThreadServerUnreachableError,
  ThreadToolFailedError,
  ThreadToolMissingError,
  ThreadUsageError,
  ThreadProjectNotFoundError,
  ThreadNeedsInputError,
  ThreadRunEndedError,
]);
const isThreadCliError = Schema.is(ThreadCliError);

/**
 * These errors are expected outcomes for a script, so they print as one line
 * on stderr instead of the runtime's logged stack trace.
 */
export const reportThreadErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isThreadCliError(error) || isServiceRpcError(error)
        ? Console.error(error.message)
        : Effect.void,
    ),
  );

const decodeFailureText = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestratorMcpFailure));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const printJson = (value: unknown) => Console.log(encodeJson(value));

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});

const decodeToolResult = Schema.decodeUnknownEffect(ToolResult);

const ProjectListResult = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      id: ProjectId,
      title: Schema.String,
      workspaceRoot: Schema.String,
      trackedFolders: Schema.optional(ProjectTrackedFolders),
      archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.Int),
});

const ThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  runId: Schema.NullOr(RunId),
});

const toolFailureDetail = (result: typeof ToolResult.Type) => {
  const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
  return Option.match(decodeFailureText(text), {
    onNone: () => text || "The tool call failed.",
    onSome: (failure) => failure.message,
  });
};

/** JSON-RPC's invalid params: the arguments failed the tool's schema. */
const INVALID_PARAMS = -32602;
const rpcErrorDetail = (error: { readonly code: number; readonly message: string }) => {
  const message = error.message.replaceAll(/\s*\n\s*/g, " ");
  return error.code === INVALID_PARAMS
    ? `The server refused the arguments: ${message}`
    : `The server refused the request: ${message}`;
};

const makeThreadTools = (session: McpToolSession, origin: string) => {
  const unexpected = (tool: string) =>
    new ThreadToolFailedError({
      tool,
      detail: `The server sent an unexpected ${tool} result. Update the t3 CLI to match the server.`,
    });
  return {
    call: Effect.fn("cli.thread.callTool")(function* <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Readonly<Record<string, unknown>>,
      schema: S,
    ): Effect.fn.Return<
      S["Type"],
      ThreadServerUnreachableError | ThreadToolFailedError | ThreadToolMissingError
    > {
      const raw = yield* session.call(tool, args).pipe(
        Effect.mapError((cause) =>
          cause.rpcError === undefined
            ? new ThreadServerUnreachableError({ origin, cause })
            : // Effect's MCP server words an unknown or hidden tool exactly this way.
              cause.rpcError.code === -32602 &&
                cause.rpcError.message === `Tool '${tool}' not found`
              ? new ThreadToolMissingError({ tool })
              : new ThreadToolFailedError({ tool, detail: rpcErrorDetail(cause.rpcError) }),
        ),
      );
      const result = yield* decodeToolResult(raw).pipe(Effect.mapError(() => unexpected(tool)));
      if (result.isError === true) {
        return yield* new ThreadToolFailedError({ tool, detail: toolFailureDetail(result) });
      }
      return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
        Effect.mapError(() => unexpected(tool)),
      );
    }),
  };
};
export type ThreadTools = ReturnType<typeof makeThreadTools>;

export const ThreadToolSessionConnector = Context.Reference<typeof mcpToolSession>(
  "@t3tools/server/cli/thread/ThreadToolSessionConnector",
  {
    defaultValue: () => mcpToolSession,
  },
);

/**
 * Signs in as a short-lived MCP client of the running server, the same way an
 * outside agent does, and revokes that session when the command ends.
 */
export const withThreadTools = Effect.fn("cli.thread.withThreadTools")(function* <A, E, R>(
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly json: boolean;
    readonly clientLabel?: string;
    readonly readOnly?: boolean;
  },
  run: (tools: ThreadTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
  );
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  const origin = runtimeState.value.origin;
  // Loads the database code, which help and a stopped server never need.
  const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueMcpClientSession({
        label: flags.clientLabel ?? "t3 thread cli",
        // The CLI runs as the machine's owner. New threads still start at
        // the project's default mode, never at this ceiling by default.
        access: flags.readOnly ? "read-only" : "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const connectSession = yield* ThreadToolSessionConnector;
    const session = yield* connectSession({
      endpoint: new URL("/mcp", origin).href,
      authorization: `Bearer ${issued.token}`,
      clientName: CLI_CLIENT_NAME,
    }).pipe(Effect.mapError((cause) => new ThreadServerUnreachableError({ origin, cause })));
    return yield* run(makeThreadTools(session, origin));
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

const readMessageArgument = Effect.fn("cli.thread.readMessage")(function* (argument: string) {
  const text =
    argument === "-"
      ? yield* Stdio.Stdio.pipe(
          Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
        )
      : argument;
  if (text.trim().length === 0) {
    return yield* new ThreadUsageError({ detail: "The message is empty." });
  }
  return text;
});

const ThreadPullRequestPage = Schema.Struct({
  pullRequests: Schema.Array(
    OrchestratorMcpThreadPullRequest.mapFields(Struct.omit(["watchStartedAt"])),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

/** Thread results preview at most 5 open pull requests; --json prints every linked one. */
const withAllPullRequests = Effect.fn("cli.thread.withAllPullRequests")(function* <
  T extends Pick<OrchestratorMcpThreadListRow, "threadId" | "pullRequests" | "pullRequestCount">,
>(tools: ThreadTools, thread: T) {
  const preview = thread.pullRequests ?? [];
  if ((thread.pullRequestCount ?? 0) <= preview.length) return thread;
  const linked: Array<(typeof ThreadPullRequestPage.Type)["pullRequests"][number]> = [];
  let cursor: string | null = null;
  do {
    const page: typeof ThreadPullRequestPage.Type = yield* tools.call(
      "list_thread_pull_requests",
      { threadId: thread.threadId, ...(cursor === null ? {} : { cursor }) },
      ThreadPullRequestPage,
    );
    linked.push(...page.pullRequests);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const keyOf = (pr: { host: string; repository: string; number: number }) =>
    `${pr.host}/${pr.repository}#${pr.number}`;
  const previewByKey = new Map(preview.map((pr) => [keyOf(pr), pr]));
  return {
    ...thread,
    pullRequests: linked.map(
      (pr) => previewByKey.get(keyOf(pr)) ?? { ...pr, watchStartedAt: null },
    ),
  };
});

export const listAllProjects = Effect.fn("cli.thread.listAllProjects")(function* (
  tools: ThreadTools,
) {
  const projects: Array<(typeof ProjectListResult.Type)["projects"][number]> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: typeof ProjectListResult.Type = yield* tools.call(
      "t3_project_list",
      { cursor, limit: 100 },
      ProjectListResult,
    );
    projects.push(...page.projects);
    cursor = page.nextCursor;
  }
  return projects;
});

/** The checkouts of the git repository at `directory`, or none outside a repository. */
const listGitCheckouts = Effect.fn("cli.thread.listGitCheckouts")(function* (directory: string) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const env = unsetInheritedRepositoryEnv(process.env, yield* HostProcess.Platform);
  const list = (args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command: "git",
        args: ["worktree", "list", "--porcelain", ...args],
        cwd: directory,
        env,
      })
      .pipe(
        Effect.option,
        Effect.map((result) =>
          Option.isSome(result) && result.value.code === 0 ? result.value.stdout : undefined,
        ),
      );
  // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
  const stdout = (yield* list(["-z"])) ?? (yield* list([]))?.replaceAll("\n", "\0") ?? "";
  return stdout.split("\0\0").flatMap((record) => {
    const [first = "", ...attributes] = record.split("\0");
    const prunable = attributes.some((attribute) => attribute.startsWith("prunable"));
    return first.startsWith("worktree ") && !attributes.includes("bare") && !prunable
      ? [first.slice("worktree ".length)]
      : [];
  });
});

const PROJECT_ID_PATTERN =
  /^(?:[a-z][a-z0-9-]*:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A project id, or a path inside a project's folder (deepest project wins).
 * A path inside a git worktree resolves as the same path in the repository's
 * other checkouts. When no registered root matches either way, an explicitly
 * tracked folder resolves to its project by the same rules.
 */
export const resolveProject = Effect.fn("cli.thread.resolveProject")(function* (
  tools: ThreadTools,
  identifier: string,
) {
  const projects = yield* listAllProjects(tools);
  const byId = projects.find((project) => project.id === identifier);
  if (byId !== undefined) return byId;

  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  // Stored roots keep the path the project was added with, which may pass
  // through a symlink (macOS /tmp), so both sides compare as real paths.
  const realPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const requestedPath = path.resolve(
    yield* HostProcess.WorkingDirectory,
    yield* expandHomePath(identifier),
  );
  const resolveExisting = (value: string) =>
    fileSystem.realPath(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.orElseSucceed(() => value),
    );
  const resolvedTarget = yield* resolveExisting(requestedPath);
  // A shell can leave a trailing CR on an id read from a CRLF file. Respect literal
  // paths first, but never treat a padded id as a new file in the cwd's project.
  const trimmedId = identifier.trim();
  if (resolvedTarget === undefined && PROJECT_ID_PATTERN.test(trimmedId)) {
    const project = projects.find((project) => project.id === trimmedId);
    if (project !== undefined) return project;
    return yield* new ThreadProjectNotFoundError({ identifier: trimmedId });
  }
  const target = resolvedTarget ?? requestedPath;
  const roots = yield* Effect.forEach(projects, (project) =>
    Effect.map(resolveExisting(project.workspaceRoot), (resolved) => ({
      project,
      root: resolved ?? project.workspaceRoot,
      absent: resolved === undefined,
    })),
  );
  const contains = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  const containingRoots = (candidate: string, originalPath?: string) => {
    // Projects can register the same directory through separate symlinks.
    const matchingPathLength = (root: string) =>
      originalPath !== undefined && contains(root, originalPath) ? root.length : 0;
    return roots
      .filter(({ root }) => contains(root, candidate))
      .toSorted(
        (left, right) =>
          right.root.length - left.root.length ||
          matchingPathLength(right.project.workspaceRoot) -
            matchingPathLength(left.project.workspaceRoot),
      );
  };

  const projectNotFound = () => new ThreadProjectNotFoundError({ identifier });
  const selectProject = Effect.fnUntraced(function* (matches: typeof roots) {
    const [first, second] = matches;
    if (first === undefined) return yield* projectNotFound();
    // A Windows registration can keep different casing from the path returned by realPath.
    const sameRoot = (value: string) => path.relative(first.root, value) === "";
    if (!second || !sameRoot(second.root) || contains(first.project.workspaceRoot, requestedPath)) {
      return first.project;
    }
    // An unregistered symlink can lead into a folder registered under several names.
    // Prefer the physical path if registered, never the first alias in list order.
    const tied = matches.filter(({ root }) => sameRoot(root));
    const physical = tied.find(({ project }) => sameRoot(project.workspaceRoot));
    if (physical) return physical.project;
    const names = tied.map(({ project }) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' matches several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  });
  const containing = containingRoots(target, requestedPath);
  if (resolvedTarget !== undefined && containing.length > 0) {
    return yield* selectProject(containing);
  }
  const containingMatch = containing[0];
  const statIfExists = (value: string) =>
    fileSystem.stat(value).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(projectNotFound),
    );
  // Git needs an existing cwd, so a path that doesn't exist yet resolves
  // through its nearest existing ancestor.
  let existing = target;
  let info = yield* statIfExists(existing);
  while (info === undefined) {
    const parent = path.dirname(existing);
    if (parent === existing) return yield* projectNotFound();
    existing = parent;
    info = yield* statIfExists(existing);
  }
  let gitDirectory = info.type === "File" ? path.dirname(target) : target;
  let checkoutTarget = target;
  if (resolvedTarget === undefined || existing !== target) {
    if (existing !== target && info.type !== "Directory") return yield* projectNotFound();
    gitDirectory = yield* realPath(existing);
    checkoutTarget = path.join(gitDirectory, path.relative(existing, target));
    if (info.type === "File") gitDirectory = path.dirname(gitDirectory);
    const canonical = containingRoots(checkoutTarget, requestedPath);
    if (canonical[0] !== undefined) {
      // A registration whose own root is absent only matches by spelling; keep it unless the
      // canonical match is closer.
      const depth = (root: string, candidate: string) => {
        const relative = path.relative(root, candidate);
        return relative === "" ? 0 : relative.split(path.sep).length;
      };
      return containingMatch?.absent &&
        depth(containingMatch.root, target) <= depth(canonical[0].root, checkoutTarget)
        ? containingMatch.project
        : yield* selectProject(canonical);
    }
  }
  if (containingMatch?.absent) return containingMatch.project;

  const resolveTrackedFolder = Effect.fnUntraced(function* (linkedTargets: readonly string[] = []) {
    const tracked = yield* Effect.forEach(projects, (project) =>
      Effect.gen(function* () {
        const trackedRoots = yield* Effect.forEach(
          (project.trackedFolders ?? []).filter((folder) => folder.discovered !== true),
          (folder) => realPath(folder.path),
        );
        return { project, trackedRoots };
      }),
    );
    const matches = new Map<ProjectId, (typeof projects)[number]>();
    for (const candidate of [checkoutTarget, ...linkedTargets]) {
      let deepest = 0;
      const closest = [];
      for (const { project, trackedRoots } of tracked) {
        for (const root of trackedRoots) {
          if (root.length < deepest || !contains(root, candidate)) continue;
          if (root.length > deepest) closest.length = 0;
          deepest = root.length;
          closest.push(project);
        }
      }
      for (const project of closest) matches.set(project.id, project);
      if (candidate === checkoutTarget && matches.size > 0) break;
    }
    const [match, ...others] = matches.values();
    if (match === undefined) return yield* projectNotFound();
    if (others.length > 0) {
      const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
      return yield* new ThreadUsageError({
        detail: `'${identifier}' is in a folder tracked by several projects: ${names.join(", ")}. Pass a project id instead.`,
      });
    }
    return match;
  });

  const listed = yield* listGitCheckouts(gitDirectory).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, realPath)),
    Effect.provide(ProcessRunner.layer),
  );
  const ownCheckout = listed
    .filter((checkout) => contains(checkout, checkoutTarget))
    .toSorted((left, right) => right.length - left.length)[0];
  if (ownCheckout === undefined) return yield* resolveTrackedFolder();
  const relative = path.relative(ownCheckout, checkoutTarget);
  const matches = new Map<ProjectId, (typeof projects)[number]>();
  const linkedTargets = listed
    .filter((checkout) => checkout !== ownCheckout)
    .map((checkout) => path.join(checkout, relative));
  for (const candidate of linkedTargets) {
    const checkoutMatches = containingRoots(candidate);
    const deepestLength = checkoutMatches[0]?.root.length;
    for (const { project, root } of checkoutMatches) {
      if (root.length !== deepestLength) break;
      matches.set(project.id, project);
    }
  }
  const [match, ...others] = matches.values();
  if (match === undefined) return yield* resolveTrackedFolder(linkedTargets);
  if (others.length > 0) {
    const names = [match, ...others].map((project) => `${project.title} (${project.id})`);
    return yield* new ThreadUsageError({
      detail: `'${identifier}' is in a git worktree shared by several projects: ${names.join(", ")}. Pass a project id instead.`,
    });
  }
  return match;
});

/** Every item on a timeline view, oldest first. */
const readTimeline = Effect.fn("cli.thread.readTimeline")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  view: "messages" | "activity",
) {
  const items: Array<OrchestratorMcpThreadTimelineItem> = [];
  let afterPosition: number | null = -1;
  let page: OrchestratorMcpThreadReadResult;
  do {
    page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        view,
        limit: READ_PAGE_LIMIT,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
        runLimit: 1,
        afterPosition,
      },
      OrchestratorMcpThreadReadResult,
    );
    items.push(...page.items);
    afterPosition = page.nextPosition;
  } while (page.hasMore && afterPosition !== null);
  return { thread: page.thread, items };
});

// After a reconnect, the provider's withdrawn draft can sort after the reply that replaced it.
const isWithdrawnReply = (item: OrchestratorMcpThreadTimelineItem) =>
  item.type === "assistant_message" && item.status === "cancelled" && item.text === "";

/**
 * The latest `count` user and assistant messages, oldest first. Positions
 * count every timeline item, so the read starts near the end and widens
 * backward only while tool and plan items leave too few messages.
 */
export const readLatestMessages = Effect.fn("cli.thread.readLatestMessages")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  count: number,
) {
  let { thread } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 1 },
    OrchestratorMcpThreadReadResult,
  );
  if (count === 0) return { thread, messages: [] };
  let messages: Array<OrchestratorMcpThreadTimelineItem> = [];
  // The newest window has no upper bound, so items added since the first
  // read are still shown.
  let before: number | undefined;
  let start = thread.itemCount;
  let span = Math.max(count, READ_PAGE_LIMIT);
  do {
    const end = before;
    start = Math.max(0, start - span);
    const window: Array<OrchestratorMcpThreadTimelineItem> = [];
    let afterPosition = start - 1;
    let page: OrchestratorMcpThreadReadResult;
    do {
      page = yield* tools.call(
        "t3_thread_read",
        {
          threadId,
          view: "messages",
          limit: READ_PAGE_LIMIT,
          maxCharsPerItem: READ_ITEM_MAX_CHARS,
          runLimit: 1,
          afterPosition,
        },
        OrchestratorMcpThreadReadResult,
      );
      window.push(
        ...page.items.filter(
          (item) =>
            (item.type === "user_message" || item.type === "assistant_message") &&
            !isWithdrawnReply(item) &&
            (end === undefined || item.position < end),
        ),
      );
      afterPosition = page.nextPosition ?? Number.POSITIVE_INFINITY;
    } while (page.hasMore && afterPosition < (end ?? Number.POSITIVE_INFINITY) - 1);
    // Only the first read carries pull request previews; later pages omit them.
    thread = Object.assign({}, thread, page.thread);
    // A window can hold the whole --messages count, too many to spread as arguments.
    messages = window.concat(messages);
    before = start;
    span *= 2;
  } while (messages.length < count && start > 0);
  return { thread, messages: messages.slice(Math.max(0, messages.length - count)) };
});

/** Item text past the read's per-item cap. */
const readFullText = Effect.fn("cli.thread.readFullText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  item: OrchestratorMcpThreadTimelineItem,
) {
  let text = item.text ?? "";
  let nextTextOffset = item.textTruncated ? (item.nextTextOffset ?? null) : null;
  while (nextTextOffset !== null) {
    const page = yield* tools.call(
      "t3_thread_read",
      {
        threadId,
        itemId: item.itemId,
        textOffset: nextTextOffset,
        runLimit: 1,
        maxCharsPerItem: READ_ITEM_MAX_CHARS,
      },
      OrchestratorMcpThreadReadResult,
    );
    const chunk = page.items.find((candidate) => candidate.itemId === item.itemId);
    if (chunk === undefined) break;
    text += chunk.text ?? "";
    nextTextOffset = chunk.textTruncated ? (chunk.nextTextOffset ?? null) : null;
  }
  return text;
});

/** The run's last assistant message, or its last error when it did not complete. */
const runResultText = Effect.fn("cli.thread.runResultText")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  type: "assistant_message" | "error",
) {
  const { items } = yield* readTimeline(
    tools,
    threadId,
    type === "assistant_message" ? "messages" : "activity",
  );
  const item = items.findLast(
    (candidate) =>
      candidate.runId === runId && candidate.type === type && !isWithdrawnReply(candidate),
  );
  return item === undefined ? null : yield* readFullText(tools, threadId, item);
});

/** The latest run's last error once it ended without completing, else null. */
const latestRunError = Effect.fn("cli.thread.latestRunError")(function* (
  tools: ThreadTools,
  thread: Pick<OrchestratorMcpThreadDetail, "threadId" | "status" | "latestRunId">,
) {
  const { status, latestRunId } = thread;
  if (latestRunId === null || status === "idle" || status === "completed") return null;
  if (!TERMINAL_RUN_STATUSES.has(status)) return null;
  return yield* runResultText(tools, thread.threadId, latestRunId, "error");
});

type WaitOutcome =
  | {
      readonly type: "ended";
      readonly runId: RunId | null;
      readonly status: OrchestratorMcpThreadStatus;
      readonly output?: Schema.Json;
    }
  | { readonly type: "needs_input" };

/**
 * Whether the thread has nothing left to do: no active run and no delegated
 * or background work. Only then is the work a later wait settles on this
 * send's own.
 */
const threadIsIdle = Effect.fn("cli.thread.threadIsIdle")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
) {
  const waited = yield* tools.call(
    "t3_thread_wait",
    { threadId, timeoutMs: 1, untilDelegatedWorkSettled: true },
    OrchestratorMcpThreadWaitResult,
  );
  return !waited.timedOut;
});

/**
 * The runs after `runId`, and whether one holds a message someone sent.
 * Background work wakes a run with a notification, never a user message, so
 * such a run is another request and its reply is not this one's.
 */
const runsAfter = Effect.fn("cli.thread.runsAfter")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
) {
  const { recentRuns } = yield* tools.call(
    "t3_thread_read",
    { threadId, limit: 1, runLimit: 50 },
    OrchestratorMcpThreadReadResult,
  );
  const own = recentRuns.find((run) => run.runId === runId);
  if (own === undefined) return { later: [], sent: true };
  const later = recentRuns.filter((run) => run.ordinal > own.ordinal);
  if (later.length === 0) return { later, sent: false };
  const { items } = yield* readTimeline(tools, threadId, "messages");
  const sent = items.some(
    (item) => item.type === "user_message" && later.some((run) => run.runId === item.runId),
  );
  return { later, sent };
});

/**
 * Waits for this exact run, following a restart to its continuation, so a
 * message another client sends meanwhile cannot stand in for its result.
 * With `followWakes`, a completed run is followed further to the runs its
 * background work wakes, as long as no one else sends to the thread.
 */
export const waitForRun = Effect.fn("cli.thread.waitForRun")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  runId: RunId,
  followWakes = false,
) {
  const waitSlice = (timeoutMs: number, untilDelegatedWorkSettled?: true) =>
    tools.call(
      "t3_thread_wait",
      {
        threadId,
        runId,
        timeoutMs,
        ...(untilDelegatedWorkSettled ? { untilDelegatedWorkSettled } : {}),
      },
      OrchestratorMcpThreadWaitResult,
    );
  const ended = (waited: OrchestratorMcpThreadWaitResult) =>
    ({
      type: "ended",
      runId: waited.runId,
      status: waited.status,
      ...(waited.output === undefined ? {} : { output: waited.output }),
    }) satisfies WaitOutcome;
  const ownRun = Effect.gen(function* () {
    while (true) {
      const waited = yield* waitSlice(WAIT_SLICE_MS);
      if (!waited.timedOut) return ended(waited);
      // A pending request on this run, or on an earlier run this one is queued
      // behind, blocks it until someone answers.
      const { thread } = yield* tools.call(
        "t3_thread_read",
        { threadId, limit: 1, runLimit: 1 },
        OrchestratorMcpThreadReadResult,
      );
      if (thread.pendingRequestCount > 0) {
        // The count is thread-wide: if this run ended since the slice, the
        // request belongs to a later run.
        const recheck = yield* waitSlice(1);
        return recheck.timedOut ? ({ type: "needs_input" } satisfies WaitOutcome) : ended(recheck);
      }
    }
  });
  const outcome = yield* ownRun;
  if (!followWakes || outcome.type !== "ended" || outcome.status !== "completed") return outcome;
  const finalRunId = outcome.runId ?? runId;
  // A provider records the run that background work wakes only after that
  // work has ended, so the thread briefly looks settled in between.
  const wakeRunRecorded = Effect.gen(function* () {
    for (let waited = 0; waited < WAKE_GRACE_MS; waited += WAKE_POLL_MS) {
      yield* Effect.sleep(WAKE_POLL_MS);
      const after = yield* runsAfter(tools, threadId, finalRunId);
      if (after.sent) return false;
      if (after.later.length > 0) return true;
    }
    return false;
  });
  let workOutlivedRun = false;
  while (true) {
    const waited = yield* waitSlice(WAIT_SLICE_MS, true);
    // `resultRun` is the thread's latest finished run, whoever sent it.
    const result = waited.timedOut ? undefined : waited.resultRun;
    // A later run can submit the result the asked run owes, so read it again.
    const settled = waited.output === undefined ? outcome : { ...outcome, output: waited.output };
    const after = yield* runsAfter(tools, threadId, finalRunId);
    if (after.sent) return settled;
    if (!waited.timedOut) {
      if (result !== undefined && after.later.some((run) => run.runId === result.runId)) {
        // A run that work woke was not asked for the result; the run before it holds it.
        return {
          type: "ended",
          runId: result.runId,
          status: result.status,
          ...(settled.output === undefined ? {} : { output: settled.output }),
        } satisfies WaitOutcome;
      }
      if (!workOutlivedRun) return settled;
      if (after.later.some((run) => !TERMINAL_RUN_STATUSES.has(run.status))) continue;
      if (after.later.length === 0 && (yield* wakeRunRecorded)) continue;
      return settled;
    }
    workOutlivedRun = true;
    const { thread } = yield* tools.call(
      "t3_thread_read",
      { threadId, limit: 1, runLimit: 1 },
      OrchestratorMcpThreadReadResult,
    );
    // Earlier runs have ended, so the request is on a run this one's work woke.
    if (thread.pendingRequestCount > 0) return { type: "needs_input" } satisfies WaitOutcome;
  }
});

/**
 * With --json the result always reaches stdout, so a script keeps the thread
 * id even when the run fails.
 */
const finishRun = Effect.fn("cli.thread.finishRun")(function* (
  tools: ThreadTools,
  input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly json: boolean;
    readonly followWakes: boolean;
  },
) {
  const outcome = yield* waitForRun(tools, input.threadId, input.runId, input.followWakes);
  const runId = outcome.type === "ended" ? (outcome.runId ?? input.runId) : input.runId;
  const status = outcome.type === "ended" ? outcome.status : "waiting";
  const reply =
    status === "completed"
      ? yield* runResultText(tools, input.threadId, runId, "assistant_message")
      : null;
  const error =
    status === "completed" || status === "waiting"
      ? null
      : yield* runResultText(tools, input.threadId, runId, "error");
  if (input.json) {
    const output = outcome.type === "ended" ? outcome.output : undefined;
    yield* printJson({
      threadId: input.threadId,
      runId,
      status,
      reply,
      error,
      ...(output === undefined ? {} : { output }),
    });
  } else if (reply !== null) {
    yield* Console.log(reply);
  }
  if (outcome.type === "needs_input") {
    return yield* new ThreadNeedsInputError({ threadId: input.threadId });
  }
  if (status !== "completed") {
    return yield* new ThreadRunEndedError({
      threadId: input.threadId,
      status,
      ...(error === null ? {} : { error }),
    });
  }
});

const titleFromMessage = (message: string) => {
  const firstLine =
    message
      .trim()
      .split(/[\r\n\u2028\u2029]/, 1)[0]
      ?.trim() ?? "";
  if (firstLine.length <= TITLE_MAX_CHARS) return firstLine;
  return `${graphemePrefix(firstLine, TITLE_MAX_CHARS - 1).trimEnd()}…`;
};

/** A title read off a `/compact` message was not chosen, so the next real message names the thread. */
const launchTitle = (title: Option.Option<string>, message: string) =>
  Option.match(title, {
    onSome: (title) => ({ title, generateTitle: false }),
    onNone: () => ({
      title: titleFromMessage(message),
      generateTitle: isNativeMaintenanceCommand({ text: message, attachments: [] }),
    }),
  });

const launchWorkspaceStrategy = Effect.fnUntraced(function* (input: {
  readonly local: boolean;
  readonly worktree: Option.Option<string>;
  readonly branch: Option.Option<string>;
}) {
  if (input.local) {
    if (Option.isSome(input.worktree) || Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({
        detail: "--local can't be combined with --worktree or --branch.",
      });
    }
    return { type: "root" as const };
  }
  if (Option.isNone(input.worktree)) {
    if (Option.isSome(input.branch)) {
      return yield* new ThreadUsageError({ detail: "--branch needs --worktree <base-ref>." });
    }
    // The server applies the project's default for new threads.
    return undefined;
  }
  return {
    type: "worktree" as const,
    baseRef: input.worktree.value,
    ...Option.match(input.branch, { onNone: () => ({}), onSome: (branch) => ({ branch }) }),
  };
});

/**
 * Options are model specific, so they need an explicit model. `true` and
 * `false` become booleans because boolean options such as fastMode only match
 * a boolean.
 */
export const launchModelSelection = Effect.fn("cli.thread.launchModelSelection")(function* (input: {
  readonly provider: Option.Option<string>;
  readonly model: Option.Option<string>;
  readonly option: ReadonlyArray<string>;
}) {
  if (Option.isSome(input.provider) !== Option.isSome(input.model)) {
    return yield* new ThreadUsageError({ detail: "--provider and --model go together." });
  }
  if (Option.isNone(input.provider) || Option.isNone(input.model)) {
    if (input.option.length > 0) {
      return yield* new ThreadUsageError({ detail: "--option needs --provider and --model." });
    }
    return undefined;
  }
  const options: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const entry of input.option) {
    const separator = entry.indexOf("=");
    const id = separator < 0 ? "" : entry.slice(0, separator).trim();
    const value = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (id.length === 0 || value.length === 0) {
      return yield* new ThreadUsageError({ detail: `--option '${entry}' is not id=value.` });
    }
    if (options.some((option) => option.id === id)) {
      return yield* new ThreadUsageError({ detail: `--option ${id} is given more than once.` });
    }
    options.push({ id, value: value === "true" ? true : value === "false" ? false : value });
  }
  return {
    instanceId: input.provider.value,
    model: input.model.value,
    ...(options.length === 0 ? {} : { options }),
  };
});

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);
const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription(
    "Wait for the agent to finish and print its reply. Exits 1 if the run fails and 2 if it waits for an answer.",
  ),
  Flag.withDefault(false),
);
const outputSchemaFlag = Flag.String("output-schema").pipe(
  Flag.withDescription(
    "File holding a JSON Schema. The agent must return data matching it; --wait --json prints it as `output`.",
  ),
  Flag.optional,
);
const decodeOutputSchema = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);
const readOutputSchema = Effect.fn("cli.thread.readOutputSchema")(function* (
  path: Option.Option<string>,
) {
  if (Option.isNone(path)) return {};
  const fileSystem = yield* FileSystem.FileSystem;
  const usage = () =>
    new ThreadUsageError({ detail: `${path.value} does not hold a JSON Schema object.` });
  const text = yield* fileSystem
    .readFileString(yield* expandHomePath(path.value))
    .pipe(Effect.mapError(usage));
  return { outputSchema: yield* decodeOutputSchema(text).pipe(Effect.mapError(usage)) };
});
const messageArgument = Argument.String("message").pipe(
  Argument.withDescription("Message for the agent, or - to read it from stdin."),
);
const threadArgument = Argument.String("thread").pipe(Argument.withDescription("Thread id."));

const providerFlag = Flag.String("provider").pipe(
  Flag.withDescription("Provider instance id. Pass with --model."),
  Flag.optional,
);
const modelOptionFlag = Flag.String("option").pipe(
  Flag.withDescription(
    "Model option as id=value (Codex: reasoningEffort=high; Claude: effort=high). Ids depend on the model. Repeat for more. Needs --provider and --model.",
  ),
  Flag.atLeast(0),
);

const decodeThreadIdValue = Schema.decodeUnknownEffect(ThreadId);
const decodeTitle = Schema.decodeUnknownEffect(TrimmedNonEmptyString);
const decodeThreadId = (value: string) =>
  decodeThreadIdValue(value.trim()).pipe(
    Effect.mapError(
      (cause) => new ThreadUsageError({ detail: `'${value}' is not a thread id.`, cause }),
    ),
  );

export const projectFlag = Flag.String("project").pipe(
  Flag.withSchema(NonBlankString),
  Flag.withDescription("Project id or a path inside the project. Defaults to this directory."),
  Flag.withDefault("."),
);

// Older servers refuse arguments they do not know, naming them in quotes.
const refusesExcludeLocalSubagents = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "ThreadToolFailedError" && error.message.includes('"excludeLocalSubagents"');

const threadListCommand = Command.make("list", {
  ...projectLocationFlags,
  project: projectFlag,
  includeSubagents: Flag.Boolean("include-subagents").pipe(
    Flag.withDescription("Include subagent child threads in the list."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List a project's threads, newest first."),
  Command.withHandler((flags) =>
    withThreadTools(
      flags,
      Effect.fn("cli.thread.list")(function* (tools) {
        const project = yield* resolveProject(tools, flags.project);
        const threads: Array<OrchestratorMcpThreadListRow> = [];
        const listPage = (cursor: number, excludeLocalSubagents: boolean) =>
          tools.call(
            "t3_thread_list",
            {
              projectId: project.id,
              includeSubagents: true,
              ...(excludeLocalSubagents ? { excludeLocalSubagents } : {}),
              limit: 100,
              cursor,
            },
            OrchestratorMcpThreadListResult,
          );
        let excludeLocalSubagents = true;
        let cursor: number | null = 0;
        while (cursor !== null) {
          const pageCursor: number = cursor;
          const page: OrchestratorMcpThreadListResult = yield* listPage(
            pageCursor,
            excludeLocalSubagents,
          ).pipe(
            Effect.catchIf(refusesExcludeLocalSubagents, () => {
              excludeLocalSubagents = false;
              return listPage(pageCursor, false);
            }),
          );
          // Servers without excludeLocalSubagents still return local subagents.
          threads.push(
            ...(flags.includeSubagents
              ? page.threads
              : page.threads.filter((thread) => thread.relationshipToParent !== "subagent")),
          );
          cursor = page.nextCursor;
        }
        if (flags.json) {
          return yield* printJson(
            yield* Effect.forEach(threads, (thread) => withAllPullRequests(tools, thread)),
          );
        }
        for (const thread of threads) {
          const status = thread.waitingForInput === true ? "needs input" : thread.status;
          const parentSuffix =
            thread.relationshipToParent === "subagent" && thread.parentThreadId !== null
              ? `  [subagent of ${thread.parentThreadId}]`
              : "";
          yield* Console.log(
            `${thread.threadId}  ${status.padEnd(11)}  ${thread.title}${parentSuffix}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const threadStartCommand = Command.make("start", {
  ...projectLocationFlags,
  project: Argument.String("project").pipe(
    Argument.withSchema(NonBlankString),
    Argument.withDescription("Project id or a path inside the project, such as ."),
  ),
  message: messageArgument,
  title: Flag.String("title").pipe(
    Flag.withDescription("Thread title. Defaults to the message's first line."),
    Flag.optional,
  ),
  generateTitle: Flag.Boolean("generate-title").pipe(
    Flag.withDescription(
      "Generate the thread's title from the message. Until it's ready, the thread shows --title or the first line.",
    ),
    Flag.withDefault(false),
  ),
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Defaults to the project's default model."),
    Flag.optional,
  ),
  option: modelOptionFlag,
  worktree: Flag.String("worktree").pipe(
    Flag.withDescription(
      "Run in a new git worktree based on this branch, tag, or commit, instead of the project folder.",
    ),
    Flag.optional,
  ),
  branch: Flag.String("branch").pipe(
    Flag.withDescription("Branch name for the new worktree."),
    Flag.optional,
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDescription("Run in the project folder, even when new threads default to a worktree."),
    Flag.withDefault(false),
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Start a thread in a project and print its id."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      const workspaceStrategy = yield* launchWorkspaceStrategy(flags);
      const modelSelection = yield* launchModelSelection(flags);
      const launch = launchTitle(flags.title, message);
      const title = yield* decodeTitle(launch.title).pipe(
        Effect.mapError((cause) => new ThreadUsageError({ detail: "The title is empty.", cause })),
      );
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.start")(function* (tools) {
          const project = yield* resolveProject(tools, flags.project);
          const launched = yield* tools.call(
            "t3_thread_launch",
            {
              projectId: project.id,
              title,
              ...(flags.generateTitle || launch.generateTitle ? { generateTitle: true } : {}),
              message,
              ...output,
              ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
              ...(modelSelection === undefined ? {} : { modelSelection }),
            },
            ThreadLaunchResult,
          );
          if (flags.wait && launched.runId !== null) {
            if (!flags.json) yield* Console.error(`Thread ${launched.threadId}`);
            return yield* finishRun(tools, {
              threadId: launched.threadId,
              runId: launched.runId,
              json: flags.json,
              followWakes: true,
            });
          }
          yield* flags.json ? printJson(launched) : Console.log(launched.threadId);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const PendingRequestList = Schema.Struct({ requestIds: Schema.Array(RuntimeRequestId) });
const PendingQuestions = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      options: Schema.Array(
        Schema.Struct({ label: Schema.String, value: Schema.optional(Schema.String) }),
      ),
      multiSelect: Schema.optional(Schema.Boolean),
      minSelections: Schema.optional(Schema.Number),
      allowCustomAnswer: Schema.optional(Schema.Boolean),
    }),
  ),
});
const PendingRequestAnswered = Schema.Struct({ sequence: NonNegativeInt });

/**
 * Resolve a named option before falling back to custom text. A checkbox must be sent
 * as a list so ACP forms don't treat it as "Other".
 */
function messageAnswer(
  question: (typeof PendingQuestions.Type)["questions"][number],
  message: string,
) {
  if (question.multiSelect === true && (question.minSelections ?? 1) > 1) return null;
  const allowsCustomAnswer = question.allowCustomAnswer !== false;
  if (question.options.length === 0) return allowsCustomAnswer ? message : null;
  const options = question.options.map(({ label, value }) => ({ label, value: value ?? label }));
  // Provider values are exact: two options can differ only in whitespace.
  const exact = options.some(({ value }) => value === message);
  const text = message.trim();
  const named = exact
    ? [message]
    : [
        ...new Set(
          options
            .filter(({ label, value }) => label.trim() === text || value.trim() === text)
            .map(({ value }) => value),
        ),
      ];
  const [value, ...others] = named;
  if (value === undefined || others.length > 0) return allowsCustomAnswer ? message : null;
  return question.multiSelect === true ? [value] : value;
}

/**
 * A run waiting on a question never reaches a message queued behind it, so the
 * message answers the question instead, as the app's composer does.
 */
const answerPendingQuestion = Effect.fn("cli.thread.answerPendingQuestion")(function* (
  tools: ThreadTools,
  threadId: ThreadId,
  message: string,
  fresh: boolean,
) {
  const { requestIds } = yield* tools.call(
    "t3_pending_request",
    { action: "list", threadId },
    PendingRequestList,
  );
  const [requestId, ...others] = requestIds;
  if (requestId === undefined) return null;
  if (fresh) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on a question, so --fresh can't start a new session. Answer the question first (send without --fresh, or in T3 Code).`,
    });
  }
  if (others.length > 0) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on ${requestIds.length} questions. Answer them in T3 Code.`,
    });
  }
  const { questions } = yield* tools.call(
    "t3_pending_request",
    { action: "read", threadId, requestId },
    PendingQuestions,
  );
  if (questions.length > 1) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on ${questions.length} questions. Answer them in T3 Code.`,
    });
  }
  const answers = questions.map((question) => [question.id, messageAnswer(question, message)]);
  if (answers.some(([, answer]) => answer === null)) {
    return yield* new ThreadUsageError({
      detail: `Thread ${threadId} is waiting on a question this message does not answer. Answer it in T3 Code.`,
    });
  }
  yield* tools.call(
    "t3_pending_request",
    { action: "respond", threadId, requestId, answers: Object.fromEntries(answers) },
    PendingRequestAnswered,
  );
  return requestId;
});

const threadSendCommand = Command.make("send", {
  ...projectLocationFlags,
  thread: threadArgument,
  message: messageArgument,
  fresh: Flag.Boolean("fresh").pipe(
    Flag.withDescription(
      "Start a new provider session without the thread's earlier context, like /clear in the composer.",
    ),
    Flag.withDefault(false),
  ),
  outputSchema: outputSchemaFlag,
  wait: waitFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Send a message to a thread. A busy thread gets it as its next turn; nothing is interrupted. A thread waiting on a question gets it as the answer.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const message = yield* readMessageArgument(flags.message);
      const output = yield* readOutputSchema(flags.outputSchema);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.send")(function* (tools) {
          // Work already running when this is sent is not this message's to wait for.
          const followWakes = flags.wait ? yield* threadIsIdle(tools, threadId) : false;
          const requestId = yield* answerPendingQuestion(tools, threadId, message, flags.fresh);
          if (requestId !== null) {
            if (flags.wait) {
              const { thread } = yield* tools.call(
                "t3_thread_read",
                { threadId, limit: 1, runLimit: 1 },
                OrchestratorMcpThreadReadResult,
              );
              const runId = thread.activeRunId ?? thread.latestRunId;
              if (runId !== null) {
                return yield* finishRun(tools, { threadId, runId, json: flags.json, followWakes });
              }
            }
            return yield* flags.json
              ? printJson({ threadId, requestId, delivery: "answered" })
              : Console.log("Answered.");
          }
          const sent = yield* tools.call(
            "t3_thread_send",
            {
              threadId,
              message,
              mode: "queue",
              ...(flags.fresh ? { freshContext: true } : {}),
              ...output,
            },
            OrchestratorMcpThreadSendResult,
          );
          if (flags.wait) {
            return yield* finishRun(tools, {
              threadId,
              runId: sent.runId,
              json: flags.json,
              followWakes,
            });
          }
          yield* flags.json
            ? printJson(sent)
            : Console.log(sent.delivery === "queued" ? "Queued." : "Sent.");
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadShowCommand = Command.make("show", {
  ...projectLocationFlags,
  thread: threadArgument,
  messages: Flag.Int("messages").pipe(
    Flag.withSchema(NonNegativeInt),
    Flag.withDescription("How many of the latest messages to print."),
    Flag.withDefault(10),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show a thread's state and its latest messages."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.show")(function* (tools) {
          const { thread, messages: latest } = yield* readLatestMessages(
            tools,
            threadId,
            flags.messages,
          );
          const messages = yield* Effect.forEach(latest, (item) =>
            readFullText(tools, threadId, item).pipe(
              Effect.map((text) => ({
                role:
                  item.type === "assistant_message"
                    ? "assistant"
                    : item.createdBy === "system"
                      ? "system"
                      : "user",
                runId: item.runId,
                createdBy: item.createdBy,
                creationSource: item.creationSource,
                senderThreadId: item.senderThreadId ?? null,
                text,
              })),
            ),
          );
          const error = yield* latestRunError(tools, thread);
          if (flags.json) {
            return yield* printJson({
              thread: yield* withAllPullRequests(tools, thread),
              messages,
              error,
            });
          }
          yield* Console.log(thread.title);
          yield* Console.log(
            [thread.threadId, thread.status, `${thread.providerInstanceId}/${thread.model}`].join(
              "  ",
            ),
          );
          if (thread.worktreePath !== null) {
            yield* Console.log(`${thread.branch ?? "(no branch)"}  ${thread.worktreePath}`);
          }
          if (thread.pendingRequestCount > 0) {
            yield* Console.log(`Waiting for ${thread.pendingRequestCount} answer(s).`);
          }
          if (error !== null) {
            yield* Console.log(`Error: ${error}`);
          }
          for (const entry of messages) {
            yield* Console.log(`\n[${entry.role}]\n${entry.text}`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadConfiguration = Schema.Struct({ threadId: ThreadId, modelSelection: ModelSelection });
const ThreadConfigured = Schema.Struct({ sequence: NonNegativeInt });

const threadConfigureCommand = Command.make("configure", {
  ...projectLocationFlags,
  thread: threadArgument,
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Model slug. Pass with --provider."),
    Flag.optional,
  ),
  option: modelOptionFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show a thread's provider, model, and options, or change them with --provider and --model.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const modelSelection = yield* launchModelSelection(flags);
      yield* withThreadTools(
        flags,
        Effect.fn("cli.thread.configure")(function* (tools) {
          if (modelSelection !== undefined) {
            yield* tools.call(
              "t3_thread_configure",
              { threadId, modelSelection },
              ThreadConfigured,
            );
          }
          const configuration = yield* tools.call(
            "t3_thread_configure",
            { threadId },
            ThreadConfiguration,
          );
          if (flags.json) {
            return yield* printJson(configuration.modelSelection);
          }
          const { instanceId, model, options = [] } = configuration.modelSelection;
          yield* Console.log(
            [
              `${instanceId}/${model}`,
              ...options.map((option) => `${option.id}=${option.value}`),
            ].join("  "),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const ThreadOrganized = Schema.Union([
  Schema.Struct({ sequence: NonNegativeInt }),
  Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
]);

const makeSettlementCommand = (action: "settle" | "unsettle") =>
  Command.make(action, {
    ...projectLocationFlags,
    thread: threadArgument,
    json: jsonFlag,
  }).pipe(
    Command.withDescription(
      action === "settle"
        ? "Settle a thread so it leaves the active list. A new message brings it back."
        : "Bring a settled thread back to the active list.",
    ),
    Command.withHandler((flags) =>
      Effect.gen(function* () {
        const threadId = yield* decodeThreadId(flags.thread);
        yield* withThreadTools(
          flags,
          Effect.fn("cli.thread.organize")(function* (tools) {
            yield* tools.call("t3_thread_organize", { threadId, action }, ThreadOrganized);
            yield* flags.json
              ? printJson({ threadId, settled: action === "settle" })
              : Console.log(action === "settle" ? "Settled." : "Unsettled.");
          }),
        );
      }).pipe(reportThreadErrors),
    ),
  );

const ACTIVE_RESUME_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const decodeRunIdValue = Schema.decodeUnknownEffect(RunId);
const decodeResumeModelSelection = Schema.decodeUnknownEffect(ModelSelection);

const threadResumeCommand = Command.make("resume", {
  ...projectLocationFlags,
  thread: threadArgument,
  run: Flag.String("run").pipe(
    Flag.withDescription("Run id to continue from. Defaults to the thread's latest run."),
    Flag.optional,
  ),
  nextProvider: Flag.Boolean("next-provider").pipe(
    Flag.withAlias("fallback"),
    Flag.withDescription(
      "Resume on the next eligible provider from your fallback policy instead of the current provider.",
    ),
    Flag.withDefault(false),
  ),
  provider: providerFlag,
  model: Flag.String("model").pipe(
    Flag.withDescription("Explicit model slug to resume on. Pass with --provider."),
    Flag.optional,
  ),
  option: modelOptionFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Resume an interrupted or usage-limited thread (including subagent child threads), optionally handing off to the next eligible fallback provider with --next-provider.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const threadId = yield* decodeThreadId(flags.thread);
      const explicitRunId = yield* Option.match(flags.run, {
        onNone: () => Effect.succeedNone,
        onSome: (rawRunId) =>
          decodeRunIdValue(rawRunId.trim()).pipe(
            Effect.asSome,
            Effect.mapError(
              (cause) => new ThreadUsageError({ detail: `'${rawRunId}' is not a run id.`, cause }),
            ),
          ),
      });
      if (
        flags.nextProvider &&
        (Option.isSome(flags.provider) || Option.isSome(flags.model) || flags.option.length > 0)
      ) {
        return yield* new ThreadUsageError({
          detail: "--next-provider cannot be combined with --provider, --model, or --option.",
        });
      }
      const rawModelSelection = yield* launchModelSelection(flags);
      const modelSelection =
        rawModelSelection === undefined
          ? undefined
          : yield* decodeResumeModelSelection(rawModelSelection).pipe(
              Effect.mapError(
                (cause) => new ThreadUsageError({ detail: "Invalid --provider/--model.", cause }),
              ),
            );

      return yield* withServiceRpc(
        {
          baseDir: flags.baseDir,
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
          clientLabel: "t3 thread resume",
          quietLogs: flags.json,
        },
        Effect.fn("cli.thread.resume")(function* (client) {
          const projection = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId,
            fields: ["runs"],
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ThreadToolFailedError({
                  tool: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
                  detail: formatServiceRpcCause(cause, `Could not read thread ${threadId}.`),
                }),
            ),
          );
          const targetRun = Option.match(explicitRunId, {
            onSome: (runId) => projection.runs.find((candidate) => candidate.id === runId),
            onNone: () =>
              projection.runs.toSorted((left, right) => right.ordinal - left.ordinal)[0],
          });
          if (targetRun === undefined) {
            return yield* new ThreadUsageError({
              detail: Option.match(explicitRunId, {
                onSome: (runId) => `Run ${runId} was not found on thread ${threadId}.`,
                onNone: () => `Thread ${threadId} has no runs to resume.`,
              }),
            });
          }
          if (ACTIVE_RESUME_RUN_STATUSES.has(targetRun.status)) {
            return yield* new ThreadUsageError({
              detail: `Run ${targetRun.id} on thread ${threadId} is currently ${targetRun.status}; wait for it to stop before resuming.`,
            });
          }

          const random = yield* SecureRandom.SecureRandom;
          const result = yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "message.dispatch",
            commandId: CommandId.make(yield* random.uuidV4()),
            createdBy: "user",
            creationSource: "web",
            threadId,
            messageId: MessageId.make(yield* random.uuidV4()),
            text: "",
            attachments: [],
            manualContinuationOfRunId: targetRun.id,
            ...(flags.nextProvider ? { useProviderFallback: true as const } : {}),
            ...(modelSelection === undefined ? {} : { modelSelection }),
            dispatchMode: { type: "start_immediately" },
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ThreadToolFailedError({
                  tool: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
                  detail: formatServiceRpcCause(cause, `Could not resume thread ${threadId}.`),
                }),
            ),
          );

          if (flags.json) {
            return yield* printJson({
              threadId,
              continuedRunId: targetRun.id,
              useProviderFallback: flags.nextProvider,
              ...(modelSelection === undefined ? {} : { modelSelection }),
              sequence: result.sequence,
            });
          }
          if (flags.nextProvider) {
            yield* Console.log(
              `Resumed thread ${threadId} from run ${targetRun.id} using next eligible fallback provider.`,
            );
          } else if (modelSelection !== undefined) {
            yield* Console.log(
              `Resumed thread ${threadId} from run ${targetRun.id} on ${modelSelection.instanceId}/${modelSelection.model}.`,
            );
          } else {
            yield* Console.log(`Resumed thread ${threadId} from run ${targetRun.id}.`);
          }
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const threadAutoFixCommand = Command.make("pr-autofix", {
  ...projectLocationFlags,
  thread: threadArgument,
  number: Flag.Int("number").pipe(Flag.withDescription("Linked PR number.")),
  repository: Flag.String("repository").pipe(Flag.optional),
  action: Argument.Literals("action", ["on", "off", "status"]).pipe(Argument.withDefault("status")),
}).pipe(
  Command.withDescription("Enable CI fixes and pushes for a linked PR, stop them or show status."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        clientLabel: "akcode thread pr-autofix",
      },
      Effect.fn("cli.thread.prAutoFix")(function* (client) {
        const threadId = yield* decodeThreadId(flags.thread);
        const config = yield* client[WS_METHODS.serverGetConfig]({});
        if (!config.environment.capabilities.pullRequestAutoFix)
          return yield* new ThreadUsageError({
            detail: "Update the AK Code server to use CI auto-fix.",
          });
        const read = client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          fields: [],
        }).pipe(
          Effect.map(
            (result) =>
              result.thread.pullRequests?.filter(
                (link) =>
                  link.source !== "stack-dismissed" &&
                  link.number === flags.number &&
                  (Option.isNone(flags.repository) || flags.repository.value === link.repository),
              ) ?? [],
          ),
        );
        const matches = yield* read;
        const link = matches[0];
        if (!link || matches.length !== 1)
          return yield* new ThreadUsageError({
            detail: "Select one linked PR with --number and, if needed, --repository.",
          });
        if (flags.action !== "status" && Boolean(link.watch?.autoFix) !== (flags.action === "on")) {
          const random = yield* SecureRandom.SecureRandom;
          yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(yield* random.uuidV4()),
            threadId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            watching: flags.action === "on",
            autoFix: true,
          });
        }
        yield* printJson({
          threadId,
          repository: link.repository,
          number: link.number,
          autoFix: (yield* read)[0]?.watch?.autoFix ?? null,
        });
      }),
    ).pipe(reportThreadErrors),
  ),
);

const watchGateCommand = Command.make("watch-gate", {
  ...projectLocationFlags,
  task: Argument.String("task"),
  kind: Flag.Literals("kind", ["none", "pr-checks", "branch-head", "url"]).pipe(Flag.optional),
  target: Flag.String("target").pipe(
    Flag.withDescription("owner/repo#123, branch, remote:branch or public HTTPS URL."),
    Flag.optional,
  ),
  cap: Flag.Int("daily-wake-cap").pipe(Flag.optional),
}).pipe(
  Command.withDescription(
    "Read or change a scheduled task's watch gate. Use --kind none to remove it.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        clientLabel: "akcode thread watch-gate",
      },
      Effect.fn("cli.thread.watchGate")(function* (client) {
        const config = yield* client[WS_METHODS.serverGetConfig]({});
        if (!config.environment.capabilities.scheduledTaskWatchGates)
          return yield* new ThreadUsageError({
            detail: "Update the AK Code server to use watch gates.",
          });
        const list = yield* Stream.runHead(client[WS_METHODS.scheduledTasksSubscribe]({}));
        const task = Option.getOrUndefined(list)?.tasks.find((entry) => entry.id === flags.task);
        if (!task) return yield* new ThreadUsageError({ detail: "Scheduled task not found." });
        const show = (saved: typeof task) =>
          printJson({
            id: saved.id,
            watchGate: saved.watchGate ?? null,
            watchGateState: saved.watchGateState ?? null,
          });
        if (Option.isNone(flags.kind) && Option.isNone(flags.cap) && Option.isNone(flags.target))
          return yield* show(task);
        const kind = Option.getOrUndefined(flags.kind) ?? task.watchGate?.kind;
        if (!kind || task.schedule.type === "webhook" || task.schedule.type === "once")
          return yield* new ThreadUsageError({
            detail: "Choose a repeating task and a gate --kind.",
          });
        const target =
          Option.getOrUndefined(flags.target) ??
          (kind === task.watchGate?.kind ? task.watchGate.target : "");
        const dailyWakeCap = Option.getOrUndefined(flags.cap) ?? task.watchGate?.dailyWakeCap ?? 4;
        if (kind !== "none" && (!target.trim() || dailyWakeCap < 1 || dailyWakeCap > 1440))
          return yield* new ThreadUsageError({
            detail: "Enter a --target and a --daily-wake-cap from 1 to 1440.",
          });
        const { task: saved } = yield* client[WS_METHODS.scheduledTasksUpsert]({
          ...task,
          schedule: task.schedule,
          requireExisting: true,
          watchGate: kind === "none" ? null : { kind, target, dailyWakeCap },
        });
        yield* show(saved);
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const threadCommand = Command.make("thread").pipe(
  Command.withDescription("Start, message, and read threads on the running server."),
  Command.withSubcommands([
    threadListCommand,
    threadStartCommand,
    threadSendCommand,
    threadShowCommand,
    threadConfigureCommand,
    threadResumeCommand,
    threadAutoFixCommand,
    watchGateCommand,
    makeSettlementCommand("settle"),
    makeSettlementCommand("unsettle"),
  ]),
);
