import {
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  linkOriginIsFenced,
  MessageId,
  type OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  type RuntimeMode,
  type ThreadGroup,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
  type ThreadHandoffProvisionPreview,
  type ThreadHandoffProvisionProject,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  isRepositoryFolder,
  isSafeAutoCloneUrl,
  remoteUrlPort,
  repositorySubdirectory,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and git work. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments with a project of its repository. */
    readonly options: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadHandoffOption>, ThreadHandoffError>;
    /**
     * What `environmentId` would do to have the thread's repository: name its project, adopt a
     * clone there, or clone it. Read-only there; only the chosen destination is asked.
     */
    readonly previewProvision: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<ThreadHandoffProvisionPreview, ThreadHandoffError>;
    /**
     * Shows a card in the calling agent's thread asking its user to move it. Nothing moves
     * until a client answers with `start`; `environmentId` is a suggestion the user may change.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly environmentId?: EnvironmentId; readonly label?: string },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and while the asking turn still runs the thread moves once it ends. Returns the
     * state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      /** A previewed clone or adoption the user accepted; never inferred. */
      readonly provisionProject?: ThreadHandoffProvisionProject | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end or
     * still preparing its destination, or clears a failed one, so its notice closes everywhere.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const NEEDS_FULL_ACCESS =
  "Cloning the repository there needs a link with full access. Link it again with full access, or add the project there first.";

const NOT_CLONEABLE =
  "This thread's repository has no remote that can be cloned automatically (https:// or ssh://, without credentials). Add the project there first.";

const PROVISION_DRIFTED =
  "This thread's repository changed since the destination was previewed. Review the move again.";

// A move acts for the user who accepted it, not for the thread's agent and its modes: the
// only ceiling there is the access the link was paired with, which must be full access.
const OWNER_LIMITS = { runtimeMode: "full-access", interactionMode: "default" } as const;

const CLONE_FOR_MOVE = ProjectToolkit.tools.t3_project_clone_for_move;

// A sleeping machine or a dropped route deserves a few more tries; a refusal does not, and a
// clone that ended there answers `failed` instead of failing the call.
const retriedPeerCall = {
  schedule: Schedule.exponential("2 seconds"),
  times: 4,
  while: (error: OrchestratorMcpFailure) => error.code === "orchestration_error",
};

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "subagentBranches")
      ? "Update T3 Code on the other machine before moving a thread with subagent branches."
      : cause.message,
    cause,
  });

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const setHandoff = (
    threadId: ThreadId,
    expected: HandoffState | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    /** The move a clear ends, so clearing a later one is its own command. */
    clearing?: string,
    acceptRequestId?: TurnItemId,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
        ),
        threadId,
        expected,
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /**
   * Ends a move as failed. An agent whose request the user accepted ended its turn to wait for
   * the move, so it is woken with the reason, as a link request's answer wakes its agent.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
  ) {
    yield* setHandoff(threadId, expected, failed, "failed");
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const asked = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (!asked || records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `The user accepted moving this thread to ${failed.label}, but the move failed: ${failed.lastError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  /**
   * The repository a project here is a checkout of, as the other environment would match or
   * clone it. `remoteUrl` is null when that remote is not one to clone automatically.
   */
  const sourceRepository = Effect.fn("ThreadHandoff.sourceRepository")(function* (
    projectId: ProjectId,
    /** Reads the remotes again, as a move must: a cached identity can predate a change. */
    refresh = false,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (here === undefined) return undefined;
    // The project's own identity reads blank while its cache is cold.
    const identity = yield* repositoryIdentities.resolve(here.workspaceRoot, { refresh });
    if (identity === null) return undefined;
    const real = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
    const subdirectory =
      identity.rootPath === undefined
        ? ""
        : (repositorySubdirectory(
            yield* real(identity.rootPath),
            yield* real(here.workspaceRoot),
          ) ?? "");
    const remoteUrl = identity.locator.remoteUrl;
    return {
      title: here.title,
      canonicalKey: identity.canonicalKey,
      originKey: identity.origin?.canonicalKey,
      subdirectory,
      remoteUrl: isSafeAutoCloneUrl(remoteUrl) ? remoteUrl : null,
      locatorUrl: remoteUrl,
      workspaceRoot: here.workspaceRoot,
      origin: identity.origin,
    };
  });
  type SourceRepository = NonNullable<Effect.Success<ReturnType<typeof sourceRepository>>>;

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const source = yield* sourceRepository(projectId);
    if (source === undefined) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
      } as const;
    }
    const key = source.canonicalKey;
    // Keys leave ports out: a project there on another port of the host is another repository.
    const port = remoteUrlPort(source.locatorUrl);
    const matchesById = new Map<
      ProjectId,
      { readonly choice: ThreadHandoffProjectChoice; readonly exact: boolean }
    >();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<
          ThreadHandoffProjectChoice & {
            readonly repositoryIdentity?:
              | {
                  readonly canonicalKey: string;
                  readonly locator: { readonly remoteUrl: string };
                  readonly rootPath?: string | undefined;
                  readonly origin?: { readonly canonicalKey: string } | undefined;
                }
              | null
              | undefined;
          }
        >;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const { id, title, workspaceRoot, repositoryIdentity } of page.projects) {
        if (
          repositoryIdentity?.canonicalKey !== key ||
          remoteUrlPort(repositoryIdentity.locator.remoteUrl) !== port
        )
          continue;
        // A fork's project there matches exactly when its upstream and folder do too.
        const exact =
          repositoryIdentity.origin?.canonicalKey === source.originKey &&
          repositoryIdentity.rootPath !== undefined &&
          isRepositoryFolder(repositoryIdentity.rootPath, workspaceRoot, source.subdirectory);
        matchesById.set(id, { choice: { id, title, workspaceRoot }, exact });
      }
      cursor = page.nextCursor;
    }
    const matches = [...matchesById.values()];
    const exact = matches.filter((match) => match.exact);
    const only = matches.length === 1 ? matches[0] : exact.length === 1 ? exact[0] : undefined;
    if (only !== undefined) return { projectId: only.choice.id, reason: null } as const;
    if (matches.length === 0) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: `No project there has this repository (${key}). Add it there first.`,
        missing: source,
      } as const;
    }
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason: `Several projects there have this repository; pick one: ${matches.map((p) => p.choice.title).join(", ")}.`,
      projectChoices: matches.map((match) => match.choice),
    } as const;
  });

  /** The project there with this thread's repository, or the one named. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, projectId);
    if (match.projectId !== null) return match.projectId;
    return yield* new ThreadHandoffError({ reason: "project_required", message: match.reason });
  });

  /** Asks the other environment for the repository, as the user who accepted the move. */
  const cloneForMove = (
    environmentId: EnvironmentId,
    args: typeof CLONE_FOR_MOVE.parametersSchema.Type,
  ) =>
    peers
      .call({
        environmentId,
        tool: CLONE_FOR_MOVE.name,
        arguments: args,
        limits: OWNER_LIMITS,
        success: CLONE_FOR_MOVE.successSchema,
      })
      .pipe(
        Effect.retry(retriedPeerCall),
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: cause.message.includes(`Tool '${CLONE_FOR_MOVE.name}' not found`)
                ? "Update T3 Code on the other machine before moving a thread there without its project, or add the project there first."
                : cause.message,
              cause,
            }),
        ),
      );

  /**
   * Drops the move's claim on a clone it started or joined there, in the background. By the
   * move's id alone: the repository here may have changed or gone since. Only a full-access
   * link could have asked for one.
   */
  const releaseClone = (handoff: {
    readonly environmentId: EnvironmentId;
    readonly handoffId: string;
  }) =>
    links.get(handoff.environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.flatMap((link) =>
        link?.access === "full-access"
          ? cloneForMove(handoff.environmentId, { mode: "cancel", handoffId: handoff.handoffId })
          : Effect.void,
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(handoffs),
      Effect.asVoid,
    );

  const provisionArgs = (source: SourceRepository & { readonly remoteUrl: string }) => ({
    remoteUrl: source.remoteUrl,
    canonicalKey: source.canonicalKey,
    ...(source.originKey === undefined ? {} : { originKey: source.originKey }),
    title: source.title,
    ...(source.subdirectory === "" ? {} : { subdirectory: source.subdirectory }),
  });

  /**
   * The repository the thread would bring there, refusing what no link may clone: a thread
   * fenced by the link it arrived over, a link below full access, or an unsafe remote.
   */
  const provisionableSource = Effect.fn("ThreadHandoff.provisionableSource")(function* (
    thread: Pick<OrchestrationV2AppThread, "projectId" | "linkOrigin" | "worktreePath">,
    link: { readonly access: string } | undefined,
  ) {
    if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
      return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
    }
    if (link?.access !== "full-access") {
      return yield* new ThreadHandoffError({ reason: "refused", message: NEEDS_FULL_ACCESS });
    }
    const source = yield* sourceRepository(thread.projectId, true);
    if (source === undefined) {
      return yield* new ThreadHandoffError({ reason: "refused", message: NOT_CLONEABLE });
    }
    // The bundle leaves out what its base remote has, so that remote's own address is the one
    // to clone: remotes sharing a repository's key can still differ, as in port.
    const base = yield* git
      .baseRemote(thread.worktreePath ?? source.workspaceRoot)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );
    const remoteUrl = base === null ? source.remoteUrl : withoutRemoteUrlCredentials(base.url);
    if (remoteUrl === null || !isSafeAutoCloneUrl(remoteUrl)) {
      return yield* new ThreadHandoffError({ reason: "refused", message: NOT_CLONEABLE });
    }
    // Keyed as the project here keys that remote, else by its address alone.
    const { origin } = source;
    const keys =
      base === null || remoteUrl === withoutRemoteUrlCredentials(source.locatorUrl)
        ? { canonicalKey: source.canonicalKey, originKey: source.originKey }
        : origin?.remoteUrl !== undefined &&
            remoteUrl === withoutRemoteUrlCredentials(origin.remoteUrl)
          ? { canonicalKey: origin.canonicalKey, originKey: undefined }
          : {
              canonicalKey: sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl),
              originKey: undefined,
            };
    return { ...source, ...keys, remoteUrl };
  });

  /** Whether `accepted` still names this thread's repository, as the preview showed it. */
  const sameProvision = (source: SourceRepository, accepted: ThreadHandoffProvisionProject) =>
    source.remoteUrl === accepted.repository &&
    source.subdirectory === (accepted.subdirectory ?? "");

  /**
   * Has the destination clone or adopt the accepted repository, asking again while it clones,
   * so no request stays idle long enough for a tunnel to drop it.
   */
  const provision = Effect.fn("ThreadHandoff.provision")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
    accepted: ThreadHandoffProvisionProject,
  ) {
    const link = yield* links.get(handoff.environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const source = yield* provisionableSource(thread, link);
    if (!sameProvision(source, accepted)) {
      return yield* new ThreadHandoffError({ reason: "refused", message: PROVISION_DRIFTED });
    }
    const args = {
      ...provisionArgs(source),
      handoffId: handoff.handoffId,
      expectedAction: accepted.action,
      expectedWorkspaceRoot: accepted.workspaceRoot,
    };
    let answer = yield* cloneForMove(handoff.environmentId, { ...args, mode: "ensure" });
    while (answer.status === "cloning") {
      answer = yield* cloneForMove(handoff.environmentId, { ...args, mode: "ensure" });
    }
    if (answer.status !== "ready" || answer.projectId === null) {
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: answer.detail ?? "The other machine did not prepare the project.",
      });
    }
    return answer.projectId;
  });

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, [...sections, ...missing, ...inventory]);
  };

  const conversation = (threadId: ThreadId, reports: ReadonlyArray<string>) =>
    threads
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 2_000,
      })
      .pipe(
        Effect.flatMap((records) =>
          DateTime.now.pipe(
            Effect.map((now) => {
              const messages: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
                role: "assistant",
                text,
                createdAt: DateTime.formatIso(now),
              }));
              let bytes = messages.reduce(
                (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
                0,
              );
              for (const message of records.messages.toReversed()) {
                if (messages.length === 2_000) break;
                if (
                  message.streaming ||
                  message.notification !== undefined ||
                  message.delegatedCompletion !== undefined ||
                  message.text.trim() === ""
                )
                  continue;
                const imported = {
                  role: message.role === "user" ? ("user" as const) : ("assistant" as const),
                  text: message.text.slice(0, 200_000),
                  createdAt: DateTime.formatIso(message.createdAt),
                };
                bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
                if (bytes > 4 * 1024 * 1024) break;
                messages.push(imported);
              }
              return messages.reverse();
            }),
          ),
        ),
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
              cause,
            }),
        ),
      );

  /** Uploads the bundle there through its signed upload route. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    packed: HandoffGit.HandoffPackage,
  ) {
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: {
          type: "file",
          name: `${packed.snapshot.slice(0, 12)}.bundle`,
          mimeType: "application/x-git-bundle",
          sizeBytes: packed.bundleBytes,
        },
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const bytes = yield* fileSystem.readFile(packed.bundlePath).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The bundle could not be read.",
            cause,
          }),
      ),
    );
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/x-git-bundle")),
        ),
      )
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return prepared.attachmentId;
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const recovering = new Map<ThreadId, string>();
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    const threadId = thread.id;
    const stopRecovering = () => {
      if (recovering.get(threadId) === handoff.handoffId) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    if (uncertain) recovering.set(threadId, handoff.handoffId);
    const scope = scopeFor(thread);
    // A confirming retry reuses the project it sent the import to; it never provisions again.
    const accepted =
      handoff.confirmingImport === true || handoff.projectId !== undefined
        ? undefined
        : handoff.provisionProject;
    let moving = handoff;
    const result = yield* Effect.gen(function* () {
      const resolvedProjectId =
        accepted === undefined
          ? yield* remoteProject(scope, handoff.environmentId, thread.projectId, handoff.projectId)
          : undefined;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        handoff.confirmingImport === true
          ? []
          : taskFolder !== null
            ? taskFolder.repositories.map(({ worktreePath, name }) => ({
                path: worktreePath,
                name,
              }))
            : project !== undefined && cwd === project.workspaceRoot
              ? yield* projectFolders({
                  workspaceRoot: project.workspaceRoot,
                  trackedFolders: project.trackedFolders ?? [],
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )
              : [];
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threadId);
      const checkouts = new Map<string, string>();
      for (const { child } of subagents.listed.toReversed()) {
        if (
          child?.worktreePath != null &&
          child.worktreePath !== cwd &&
          !checkouts.has(child.worktreePath)
        ) {
          checkouts.set(
            child.worktreePath,
            movedBranch(handoff.handoffId, checkouts.size, child.branch),
          );
        }
      }
      const requested = [
        ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
        ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
      ];
      // A retry still confirms the import it sent when the checkout is gone since.
      const orSentBundle = <E>(error: E) =>
        handoff.sentBundle === undefined ? Effect.fail(error) : Effect.undefined;
      const packed =
        cwd === undefined
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                // A folder outside git is refused too: moving only the conversation leaves its files behind.
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
                Effect.catch(orSentBundle),
              );
      // Packed first, so a checkout that cannot move never leaves a clone behind there.
      const projectId =
        accepted === undefined ? resolvedProjectId! : yield* provision(thread, handoff, accepted);
      if (accepted !== undefined) {
        const { provisionProject: _accepted, ...rest } = handoff;
        moving = { ...rest, projectId };
        // Kept before anything is sent, so a retry imports into this project, never another.
        yield* setHandoff(threadId, "departing", moving, "provisioned").pipe(
          Effect.uninterruptible,
        );
      }
      const uploaded =
        packed === undefined
          ? undefined
          : yield* upload(scope, handoff.environmentId, packed).pipe(
              Effect.map((attachmentId) => ({
                attachmentId,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              })),
              Effect.catch(orSentBundle),
            );
      const bundle = uploaded ?? handoff.sentBundle;
      const extras = packed?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        handoff.continuationPrompt ??
        (bundle === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const lfsNotice = packed?.lfs
        ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
        : extras.some((extra) => extra.commit !== null && extra.lfs)
          ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : "";
      const importArgs = {
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        messages: yield* conversation(threadId, subagentReports(subagents, extras)),
        continuationPrompt: continuation.slice(0, 120_000 - lfsNotice.length) + lfsNotice,
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      };
      const importWith = (args: typeof importArgs & { readonly group?: ThreadGroup }) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, args);
      const group = thread.group;
      const importThere = group
        ? importWith({ ...importArgs, group }).pipe(
            Effect.catchIf(
              (error) =>
                refusesArgument(error, "group") && !refusesArgument(error, "subagentBranches"),
              () => importWith(importArgs),
            ),
          )
        : importWith(importArgs);
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...moving,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, handoff.handoffId))),
          Effect.uninterruptible,
        );
      }
      const reply = yield* Effect.result(importThere);
      if (reply._tag === "Success") return reply.success;
      if (reply.failure.code !== "orchestration_error") {
        // A retried import returns the thread an earlier one created, so a refusal means none landed.
        uncertain = false;
        return yield* fromRemote(reply.failure);
      }
      uncertain = true;
      return yield* importThere.pipe(Effect.mapError(() => fromRemote(reply.failure)));
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(threadId, "departing", {
        state: "failed",
        handoffId: handoff.handoffId,
        environmentId: handoff.environmentId,
        label: handoff.label,
        lastError: result.failure.message,
      });
      // A clone there that this move started or joined is no one's now.
      if (accepted !== undefined) yield* releaseClone(handoff);
      stopRecovering();
      return yield* result.failure;
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(threadId, "departing", departed, "departed");
    stopRecovering();
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  // The departure of each move, so cancelling before its import can stop it.
  const departures = new Map<
    string,
    Fiber.Fiber<OrchestrationV2ThreadHandoff, ThreadHandoffError>
  >();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    const fiber = yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          departing.delete(handoffId);
          departures.delete(handoffId);
        }),
      ),
      Effect.forkIn(handoffs),
    );
    departures.set(handoffId, fiber);
    const exit = yield* Fiber.await(fiber);
    if (Exit.isSuccess(exit)) return exit.value;
    // Cancelled before its import: the thread stays here, as cancel left it.
    if (Cause.hasInterruptsOnly(exit.cause)) return undefined;
    return yield* Effect.failCause(exit.cause);
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "not_found",
              message: "The thread was not found.",
              cause,
            }),
        ),
      );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
      const cwd =
        records.thread.worktreePath ??
        (yield* projects.getById(records.thread.projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ));
      // The move would refuse it once accepted, so no destination is offered.
      const notGit = cwd !== undefined && !(yield* git.canPack(cwd));
      const fenced =
        records.thread.linkOrigin !== undefined && linkOriginIsFenced(records.thread.linkOrigin);
      return yield* Effect.forEach(
        listed,
        (link) =>
          Effect.gen(function* () {
            const destination = { environmentId: link.environmentId, label: link.label };
            if (link.status !== "reachable" || link.access === "read-only") {
              return {
                ...destination,
                projectId: null,
                reason:
                  link.status === "expired"
                    ? "The link expired."
                    : link.status !== "reachable"
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
            ).pipe(
              Effect.map((match) => ({
                ...destination,
                projectId: match.projectId,
                reason: match.reason,
                ...("projectSelectionRequired" in match
                  ? { projectSelectionRequired: match.projectSelectionRequired }
                  : {}),
                ...("projectChoices" in match ? { projectChoices: match.projectChoices } : {}),
                // Only a full-access link may clone there, and only a remote safe to clone.
                ...("missing" in match &&
                match.missing.remoteUrl !== null &&
                link.access === "full-access" &&
                !fenced
                  ? { canProvisionProject: true }
                  : {}),
              })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const previewProvision: ThreadHandoff["Service"]["previewProvision"] = Effect.fn(
    "ThreadHandoff.previewProvision",
  )(function* (input) {
    const { thread } = yield* threads
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.mapError(notFound));
    if (thread.archivedAt !== null) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Unarchive the thread to move it.",
      });
    }
    const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
      (candidate) => candidate.environmentId === input.environmentId,
    );
    if (link === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "That environment is not linked.",
      });
    }
    const source = yield* provisionableSource(thread, link);
    const answer = yield* cloneForMove(input.environmentId, {
      ...provisionArgs(source),
      mode: "preview",
    });
    return {
      action: answer.action,
      projectId: answer.projectId,
      repository: answer.repository,
      workspaceRoot: answer.workspaceRoot,
      repositoryRoot: answer.repositoryRoot,
      ...(answer.subdirectory === undefined ? {} : { subdirectory: answer.subdirectory }),
    };
  });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      yield* closeOpenRequests(threadId);
      yield* recordRequest(
        {
          id: TurnItemId.make(
            `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
          ),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          ...suggestion,
          continuationPrompt: input.continuationPrompt,
        },
        "pending",
      );
      return suggestion;
    },
  );

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      const request =
        input.turnItemId === undefined
          ? undefined
          : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
      if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This request to move the thread was already answered.",
        });
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      const accepted = input.provisionProject;
      if (accepted !== undefined) {
        if (input.projectId !== undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Name a project there or a repository to provision there, not both.",
          });
        }
        const source = yield* provisionableSource(thread, link);
        if (!sameProvision(source, accepted)) {
          return yield* new ThreadHandoffError({ reason: "refused", message: PROVISION_DRIFTED });
        }
      }
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      // Resolved once and kept, so a restart mid-move lands in the same project. One the
      // destination provisions is resolved as the move departs, after its checkout packs.
      const projectId =
        accepted === undefined
          ? yield* remoteProject(
              scopeFor(thread),
              input.environmentId,
              thread.projectId,
              projectHint,
            )
          : undefined;
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some(
        (run) =>
          run.status === "running" ||
          run.status === "starting" ||
          run.status === "waiting" ||
          run.status === "queued" ||
          run.status === "preparing",
      );
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        ...(projectId === undefined ? {} : { projectId }),
        ...(accepted === undefined ? {} : { provisionProject: accepted }),
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (busy) {
          // The agent that asked is still in its turn; anything else the user stops first.
          if (request === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request.id);
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          if (settled.thread.handoff === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message sent in the meantime keeps this thread here.",
            });
          }
          return settled.thread.handoff;
        }
        if (yield* subagentsStillWork(input.threadId)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: SUBAGENTS_STILL_WORK,
          });
        }
        const moving: OrchestrationV2ThreadHandoff = { state: "departing", ...base };
        yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
    },
  );

  const ARRIVING = "The thread is already arriving there, so its move can no longer be cancelled.";

  /**
   * Stops a departure before it sends the import: the thread stays here, and the destination
   * drops this move's claim on a clone it was making, which stops only if no one else needs it.
   */
  const cancelDeparture = Effect.fn("ThreadHandoff.cancelDeparture")(function* (
    threadId: ThreadId,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    if (handoff.confirmingImport === true) {
      return yield* new ThreadHandoffError({ reason: "refused", message: ARRIVING });
    }
    const fiber = departures.get(handoff.handoffId);
    if (fiber !== undefined) yield* Fiber.interrupt(fiber);
    const { thread } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(notFound));
    const now = thread.handoff;
    if (now?.state !== "departing" || now.handoffId !== handoff.handoffId) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread has no move to cancel.",
      });
    }
    if (now.confirmingImport === true) {
      // The import may have gone out as the departure stopped: let it finish confirming.
      yield* settle(threadId).pipe(Effect.forkIn(handoffs));
      return yield* new ThreadHandoffError({ reason: "refused", message: ARRIVING });
    }
    yield* setHandoff(threadId, "departing", null, "cancel", handoff.handoffId);
    if (handoff.provisionProject !== undefined) yield* releaseClone(handoff);
  });

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (
        handoff?.state === "departing" &&
        (input.handoffId === undefined || handoff.handoffId === input.handoffId)
      ) {
        return yield* cancelDeparture(input.threadId, handoff);
      }
      if (
        (handoff?.state !== "pending" && handoff?.state !== "failed") ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(
        input.threadId,
        handoff.state,
        null,
        handoff.state === "failed" ? "dismiss" : "cancel",
        handoff.handoffId,
      );
      // Whether it ever claimed a clone there is not kept; letting go of none changes nothing.
      if (handoff.state === "failed") yield* releaseClone(handoff);
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        if (live) return;
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        const writtenSince = records.messages.some(
          (message) => asked !== undefined && DateTime.isGreaterThan(message.createdAt, asked),
        );
        if (writtenSince || records.runs.some((run) => run.status === "queued")) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          return;
        }
        if (yield* subagentsStillWork(threadId)) {
          const {
            acceptedAt: _a,
            projectId: _p,
            provisionProject: _pp,
            continuationPrompt: _c,
            ...failed
          } = handoff;
          yield* failMove(threadId, "pending", {
            ...failed,
            state: "failed",
            lastError: SUBAGENTS_STILL_WORK,
          });
          return;
        }
        const { acceptedAt: _accepted, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getShellSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.match(snapshot, {
            onNone: () => [],
            onSome: (shells) =>
              shells.threads.filter(
                (shell) =>
                  shell.handoff?.state === "pending" || shell.handoff?.state === "departing",
              ),
          }),
          (shell) => settle(shell.id).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamDomainEvents,
          onSome: ({ snapshotSequence }) => threads.streamDomainEventsFrom(snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                event.payload.status,
              ),
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({
    options,
    previewProvision,
    propose,
    start,
    cancel,
    adopt,
    start_,
    settle,
  });
});

export const layer = Layer.effect(ThreadHandoff, make);
