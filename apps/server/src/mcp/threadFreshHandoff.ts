import {
  CommandId,
  type EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadFreshHandoffInput,
  type OrchestratorMcpThreadFreshHandoffResult,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { freshHandoffStartPrompt, HANDOFF_FILE_CHAR_LIMIT } from "@t3tools/shared/threadHandoff";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import * as ServerConfig from "../config.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  assertFullAccess,
  type Caller,
  dispatchFailure,
  readCaller,
  threadNotFound,
  unavailable,
} from "./threadAccess.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";

const TITLE_MAX_LENGTH = 512;
const CONTINUED_SUFFIX = " (cont.)";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const continuedTitle = (source: string) =>
  `${Array.from(source.trim())
    .slice(0, TITLE_MAX_LENGTH - CONTINUED_SUFFIX.length)
    .join("")}${CONTINUED_SUFFIX}`.trim();

/** The handoff file's absolute path and text, refused when it cannot start a thread. */
const readHandoffFile = Effect.fn("ThreadFreshHandoff.readFile")(function* (
  caller: Caller,
  file: string,
  worktreePath: string | null,
  projectRoot: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const base = worktreePath ?? projectRoot;
  const absolutePath = path.isAbsolute(file)
    ? path.resolve(file)
    : base === undefined
      ? undefined
      : path.resolve(base, file);
  if (absolutePath === undefined) {
    return yield* invalid(
      `The handoff file ${file} is relative, and the thread has no checkout to resolve it against. Pass an absolute path.`,
    );
  }
  // The prompt tells agents to save here, so any caller may hand off from it.
  const roots = [worktreePath, projectRoot, path.join(baseDir, "handoffs")];
  const outsideWorkspace =
    "The handoff file must be inside this thread's worktree, its project root, or the RuCode home's handoffs folder unless the caller has full access. Save it in one of them and call again.";
  const fullAccess = yield* Effect.isSuccess(assertFullAccess(caller, outsideWorkspace));
  if (
    !fullAccess &&
    !roots.some((root) => root != null && isWithinRoot(path, absolutePath, root))
  ) {
    return yield* invalid(outsideWorkspace);
  }

  const unreadable = invalid(`The handoff file ${absolutePath} does not exist or cannot be read.`);
  const realPath = yield* fs.realPath(absolutePath).pipe(Effect.mapError(() => unreadable));
  if (!fullAccess) {
    const realRoots = yield* Effect.forEach(roots, (root) =>
      root == null
        ? Effect.succeed(null)
        : fs.realPath(root).pipe(Effect.orElseSucceed(() => null)),
    );
    if (!realRoots.some((root) => root !== null && isWithinRoot(path, realPath, root))) {
      return yield* invalid(outsideWorkspace);
    }
  }
  const info = yield* fs.stat(realPath).pipe(Effect.mapError(() => unreadable));
  if (info.type !== "File") return yield* invalid(`${absolutePath} is not a file.`);
  const tooLong = invalid(
    `The handoff file ${absolutePath} is over ${HANDOFF_FILE_CHAR_LIMIT.toLocaleString("en-US")} characters. Shorten it and call again.`,
  );
  // UTF-8 spends at most 3 bytes per UTF-16 unit, so a file this large is too long unread.
  if (info.size > BigInt(HANDOFF_FILE_CHAR_LIMIT * 3)) return yield* tooLong;
  const content = yield* fs.readFileString(realPath).pipe(Effect.mapError(() => unreadable));
  if (content.trim() === "") return yield* invalid(`The handoff file ${absolutePath} is empty.`);
  if (content.length > HANDOFF_FILE_CHAR_LIMIT) return yield* tooLong;
  return { absolutePath, content };
});

const handoffKey = Effect.fn("ThreadFreshHandoff.key")(function* (
  sourceThreadId: ThreadId,
  absolutePath: string,
  content: string,
) {
  const crypto = yield* Digest.Digest;
  const digest = yield* crypto
    .digest(
      Digest.sha256,
      new TextEncoder().encode(`${sourceThreadId}\n${absolutePath}\n${content}`),
    )
    .pipe(Effect.mapError(unavailable));
  return Hex.encode(digest).slice(0, 32);
});

/** The linked environment's project with the source's repository, or the one the caller named. */
const resolveRemoteProject = Effect.fn("ThreadFreshHandoff.resolveRemoteProject")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: EnvironmentId,
  key: string | undefined,
  requested: ProjectId | undefined,
) {
  if (requested !== undefined) return requested;
  if (key === undefined) {
    return yield* invalid(
      "Pass targetProjectId: this thread's project has no repository to match there. t3_project_list with that environmentId lists its projects.",
    );
  }
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const matches: Array<{ readonly id: ProjectId; readonly title: string }> = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
      yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
        cursor,
        limit: 100,
      });
    matches.push(
      ...listed.projects.filter((project) => project.repositoryIdentity?.canonicalKey === key),
    );
    cursor = listed.nextCursor;
  }
  if (matches.length === 1) return matches[0]!.id;
  return yield* invalid(
    matches.length === 0
      ? `No project there has this repository (${key}). Pass targetProjectId; t3_project_list with that environmentId lists them.`
      : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass targetProjectId.`,
  );
});

const launchHere = Effect.fn("ThreadFreshHandoff.launchHere")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  source: OrchestrationV2ThreadShell,
  input: {
    readonly key: string;
    readonly title: string;
    readonly file: string;
    readonly content: string;
  },
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  // Not scoped to the caller's session, so `t3 thread handoff` retried from a new process
  // finds the same thread; the key already names the source thread and the file.
  const commandId = CommandId.make(`mcp:fresh-handoff:${input.key}`);
  const threadId = ThreadId.make(commandId);
  const launched = yield* launches
    .launch({
      commandId,
      threadId,
      projectId: source.projectId,
      title: input.title,
      titleRenamed: true,
      modelSelection: source.modelSelection,
      runtimeMode: source.runtimeMode,
      interactionMode: source.interactionMode,
      ...(source.toolOverrides === undefined ? {} : { toolOverrides: source.toolOverrides }),
      workspaceStrategy:
        source.worktreePath === null
          ? { type: "root" }
          : {
              type: "existing_worktree",
              worktreePath: source.worktreePath,
              ...(source.branch === null ? {} : { branch: source.branch }),
            },
      initialMessage: {
        messageId: MessageId.make(commandId),
        text: freshHandoffStartPrompt({
          sourceTitle: source.title,
          file: input.file,
          content: input.content,
          sameMachine: true,
        }),
        attachments: [],
      },
      createdBy: "agent",
      creationSource: "mcp",
      // The continuation stays inside whatever link fence held the thread it continues.
      ...(source.linkOrigin === undefined ? {} : { linkOrigin: source.linkOrigin }),
      handedOffFrom: {
        environmentId: scope.environmentId,
        threadId: source.id,
        title: source.title,
        file: input.file,
      },
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementProviderInstanceDisabledError"
          ? invalid(error.message)
          : isAboveCeilingError(error.cause)
            ? invalid(error.cause.message)
            : unavailable(),
      ),
    );
  const thread = launched.projection.thread;
  return {
    environmentId: scope.environmentId,
    threadId: thread.id,
    title: thread.title,
    link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
  };
});

const launchThere = Effect.fn("ThreadFreshHandoff.launchThere")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  environmentId: EnvironmentId,
  source: OrchestrationV2ThreadShell,
  input: {
    readonly key: string;
    readonly title: string;
    readonly file: string;
    readonly content: string;
    readonly repositoryKey: string | undefined;
    readonly targetProjectId: ProjectId | undefined;
  },
) {
  if (scope.linkedEnvironments === false) {
    return yield* invalid(
      "Linked environments is off on this machine, so the fresh thread cannot start on another one. Omit targetEnvironmentId to start it here.",
    );
  }
  const links = yield* PeerLinks.PeerLinks;
  const link = yield* links.get(environmentId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(link)) {
    return yield* invalid(
      `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
    );
  }
  const projectId = yield* resolveRemoteProject(
    scope,
    environmentId,
    input.repositoryKey,
    input.targetProjectId,
  );
  const forwarding = yield* PeerForwarding.PeerForwarding;
  // No modelSelection: provider instances differ between machines, so that one's default runs it.
  const launched = yield* forwarding.call(
    scope,
    ProjectToolkit.tools.t3_thread_launch,
    environmentId,
    {
      projectId,
      title: input.title,
      message: freshHandoffStartPrompt({
        sourceTitle: source.title,
        file: input.file,
        content: input.content,
        sameMachine: false,
      }),
      clientRequestId: `fresh-handoff:${input.key}`,
      handedOffFrom: {
        environmentId: scope.environmentId,
        threadId: source.id,
        title: source.title,
        file: input.file,
      },
    },
  );
  return {
    environmentId,
    threadId: launched.threadId,
    title: input.title,
    ...(launched.link === undefined ? {} : { link: launched.link }),
  };
});

/**
 * Starts a thread with none of the source thread's conversation, from the handoff file its
 * agent wrote, here or in a linked environment, and records the link both ways.
 */
export const freshHandoff = Effect.fn("ThreadFreshHandoff.start")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  input: OrchestratorMcpThreadFreshHandoffInput,
) {
  const caller = yield* readCaller();
  const { threads } = caller;
  const sourceId = input.threadId ?? scope.thread?.threadId;
  if (sourceId === undefined) return yield* invalid("Pass threadId: there is no calling thread.");
  const source = yield* threads.getThreadShell(sourceId).pipe(Effect.mapError(unavailable));
  if (source === null || source.deletedAt !== null) {
    return yield* threadNotFound(threads, scope, sourceId, `Thread ${sourceId} was not found.`);
  }
  const project = yield* ProjectService.ProjectService.pipe(
    Effect.flatMap((projects) => projects.getById(source.projectId)),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );
  const { absolutePath, content } = yield* readHandoffFile(
    caller,
    input.file,
    source.worktreePath,
    project?.workspaceRoot,
  );
  const key = yield* handoffKey(source.id, absolutePath, content);
  const title = input.title ?? continuedTitle(source.title);
  const target = PeerForwarding.remoteTarget(scope, input.targetEnvironmentId);
  const started =
    target === undefined
      ? yield* launchHere(scope, source, { key, title, file: absolutePath, content })
      : yield* launchThere(scope, target, source, {
          key,
          title,
          file: absolutePath,
          content,
          repositoryKey: project?.repositoryIdentity?.canonicalKey,
          targetProjectId: input.targetProjectId,
        });
  yield* threads
    .dispatch({
      type: "thread.handed-off.record",
      // The target is part of the id: the same file handed to a second machine is a new record.
      commandId: CommandId.make(
        `command:fresh-handoff:${key}:${started.environmentId}:${started.threadId}:record`,
      ),
      threadId: source.id,
      handedOffTo: {
        environmentId: started.environmentId,
        threadId: started.threadId,
        title: started.title,
      },
    })
    .pipe(Effect.mapError(dispatchFailure));
  return {
    ...started,
    message:
      "Started the fresh thread. Tell the user its link and end your turn; do not continue the work here.",
  } satisfies OrchestratorMcpThreadFreshHandoffResult;
});
