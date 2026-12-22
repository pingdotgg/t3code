import {
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  linkOriginIsFenced,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  type RepositoryIdentity,
  repositoryGroupingKeyOf,
  type RuntimeMode,
  type ThreadGroup,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { withoutAgentAdvice } from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { UPLOAD_OWNER_REFUSAL } from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and files. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments that can accept the move. */
    readonly options: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly options: ReadonlyArray<ThreadHandoffOption>; readonly scratch: boolean },
      ThreadHandoffError
    >;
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
     * request, and while the asking turn still runs the thread moves once it ends, as any move
     * to a cloud does. Returns the state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * clears a failed one, so its notice closes on every client.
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

// Older peers returned invalid_request for conflicts that prove the thread already landed.
const ALREADY_IMPORTED_REFUSAL = /^This handoff was already imported /;
const NOT_PENDING = "The file must be a pending upload from t3_attachment_prepare_upload.";

const isLegacyWorkspaceRefusal = (message: string) =>
  message === "Only the caller that prepared a pending upload can import it." ||
  message === "The upload was not found. Upload it again." ||
  message === NOT_PENDING ||
  message === "The No project folder could not be unpacked safely." ||
  message ===
    "The destination cannot preserve all file names in this folder. Check for names that differ only by case." ||
  message ===
    "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again." ||
  message.endsWith(
    " is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.",
  ) ||
  message.endsWith(
    " here has commits the handed-off work lacks. Reconcile the branches, then hand off again.",
  );

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "scratch")
      ? "Update T3 Code on the other machine before moving a No project thread."
      : refusesArgument(cause, "subagentBranches")
        ? "Update T3 Code on the other machine before moving a thread with subagent branches."
        : withoutAgentAdvice(cause.message),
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
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const crypto = yield* Digest.Digest;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const addingProjects = yield* KeyedLock.make<string>();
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

  /**
   * The user moving the thread, whose own access adds the project there: its agent may be held
   * to modes that cannot. The link's access still bounds it.
   */
  const userScopeFor = (
    thread: OrchestrationV2AppThread,
  ): McpInvocationContext.McpInvocationScope => {
    const { thread: _agent, ...scope } = scopeFor(thread);
    return {
      ...scope,
      thread: undefined,
      client: {
        sessionId: scope.requestNamespace,
        label: thread.title,
        access: "full-access",
        senderThread: { environmentId: hereId, threadId: thread.id, title: thread.title },
      },
    };
  };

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
          (error) =>
            new ThreadHandoffError({
              reason: "refused",
              // The orchestrator's own message names only the command; its reason is the cause.
              message:
                "cause" in error && typeof error.cause === "string" ? error.cause : error.message,
            }),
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

  /** A project here with its repository, or undefined when that has no remote to know it by. */
  const repositoryHere = Effect.fn("ThreadHandoff.repositoryHere")(function* (
    projectId: ProjectId,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const repository =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    return here === undefined || repository === null ? undefined : { here, repository };
  });
  type RepositoryHere = Effect.Success<ReturnType<typeof repositoryHere>>;

  const inspectRemoteProjects = Effect.fn("ThreadHandoff.inspectRemoteProjects")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    source: RepositoryHere,
    cloud: boolean,
  ) {
    if (source === undefined) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: cloud
          ? "This project has no Git remote, so the cloud cannot clone it. Push it to one, then move the thread again."
          : "Choose the destination project for this thread.",
      } as const;
    }
    const { repository } = source;
    const matchesById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    const sameOriginById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<
          ThreadHandoffProjectChoice & {
            readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
          }
        >;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const { id, title, workspaceRoot, repositoryIdentity } of page.projects) {
        if (!repositoryIdentity) continue;
        if (repositoryIdentity.canonicalKey === repository.canonicalKey) {
          matchesById.set(id, { id, title, workspaceRoot });
        } else if (
          repositoryGroupingKeyOf(repositoryIdentity) === repositoryGroupingKeyOf(repository)
        ) {
          sameOriginById.set(id, { id, title, workspaceRoot });
        }
      }
      cursor = page.nextCursor;
    }
    // A clone of a fork has no upstream remote, which is what names the repository here.
    const matches = [...(matchesById.size > 0 ? matchesById : sameOriginById).values()];
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    // The move adds it there.
    if (matches.length === 0 && cloud) return { projectId: null, reason: null } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${repository.canonicalKey}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  /** Has a cloud clone the repository and opens the same folder of it as a project. */
  const addProjectThere = Effect.fn("ThreadHandoff.addProjectThere")(function* (
    thread: OrchestrationV2AppThread,
    environmentId: EnvironmentId,
    handoffId: string,
    { here, repository }: NonNullable<RepositoryHere>,
  ) {
    const scope = userScopeFor(thread);
    const folder = `~/${repository.name ?? "project"}`;
    const clone = (destinationPath: string) =>
      forwarding.call(scope, ProjectToolkit.tools.t3_project_clone, environmentId, {
        remoteUrl: repository.origin?.remoteUrl ?? repository.locator.remoteUrl,
        destinationPath,
      });
    const { cwd } = yield* clone(folder).pipe(
      // Such as a clone an earlier move was cut off from opening. One is never adopted.
      Effect.catchIf(
        (error) => error.message.startsWith("Destination path already exists"),
        () => clone(`${folder}-${handoffId.slice(0, 8)}`),
      ),
    );
    const below = path.relative(repository.rootPath ?? here.workspaceRoot, here.workspaceRoot);
    const nested = below !== "" && !below.startsWith("..") && !path.isAbsolute(below);
    const added = yield* forwarding.call(
      scope,
      ProjectToolkit.tools.t3_project_create,
      environmentId,
      {
        title: here.title,
        workspaceRoot: nested ? `${cwd}/${below.replaceAll("\\", "/")}` : cwd,
        // The folder can be part of the work that has not been pushed.
        ...(nested ? { createWorkspaceRootIfMissing: true } : {}),
      },
    );
    return added.id;
  }, Effect.mapError(fromRemote));

  const isCloud = (environmentId: EnvironmentId) =>
    links.get(environmentId).pipe(
      Effect.map((link) => Option.getOrUndefined(link)?.cloudThreads === true),
      Effect.orElseSucceed(() => false),
    );

  /** A scratch folder that has become a Git checkout still moves with its history. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    thread: OrchestrationV2AppThread,
    requested: ProjectId | undefined,
    /** The move under way, which a cloud adds a missing project for. */
    handoffId?: string,
  ) {
    if (
      thread.worktreePath !== null &&
      (yield* managedFolders.isScratchProject(thread.projectId)) &&
      !(yield* git.canPack(thread.worktreePath))
    )
      return undefined;
    if (requested !== undefined) return requested;
    const source = yield* repositoryHere(thread.projectId);
    const cloud = handoffId !== undefined && (yield* isCloud(environmentId));
    const resolve = Effect.gen(function* () {
      const match = yield* inspectRemoteProjects(scope, environmentId, source, cloud);
      if (match.projectId !== null) return match.projectId;
      if (match.reason === null && source !== undefined && handoffId !== undefined) {
        return yield* addProjectThere(thread, environmentId, handoffId, source);
      }
      return yield* new ThreadHandoffError({
        reason: "project_required",
        message: match.reason ?? "Choose the destination project for this thread.",
      });
    });
    // Threads of one repository moving at once must not each add it.
    return yield* cloud && source !== undefined
      ? addingProjects.withLock(`${environmentId} ${source.repository.canonicalKey}`, resolve)
      : resolve;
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
              const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
                role: "assistant",
                text,
                createdAt: DateTime.formatIso(now),
              }));
              const messages: Array<OrchestratorMcpImportedMessage> = [];
              let bytes = chunks.reduce(
                (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
                0,
              );
              for (const message of records.messages.toReversed()) {
                if (messages.length + chunks.length === 2_000) break;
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
              if (chunks.length > 0) {
                // Both import budgets favor recent messages. Keep the last exchange after the reports.
                const user = messages.findIndex((message) => message.role === "user");
                const assistant = messages.findIndex((message) => message.role === "assistant");
                messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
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
    packed: Pick<HandoffGit.HandoffPackage, "bundlePath" | "bundleBytes"> & {
      readonly snapshot?: string;
    },
    beforeSend?: (attachmentId: string) => Effect.Effect<void, ThreadHandoffError>,
  ) {
    const mimeType =
      packed.snapshot === undefined ? "application/x-tar" : "application/x-git-bundle";
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: {
          type: "file",
          name:
            packed.snapshot === undefined
              ? "scratch.tar"
              : `${packed.snapshot.slice(0, 12)}.bundle`,
          mimeType,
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
    if (beforeSend) yield* beforeSend(prepared.attachmentId);
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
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

  type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;
  // Subagent snapshot commits belong to a particular upload. Repacking can change their ids.
  interface Recovery {
    readonly handoffId: string;
    upload?: {
      readonly bundle: NonNullable<Departing["sentBundle"]>;
      readonly extras: ReadonlyArray<HandoffGit.HandoffExtra>;
      readonly lfs: boolean;
    };
  }
  const recovering = new Map<ThreadId, Recovery>();
  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    starting: Departing,
  ) {
    const threadId = thread.id;
    let handoff = starting;
    const previous = recovering.get(threadId);
    const recovery: Recovery =
      previous?.handoffId === handoff.handoffId ? previous : { handoffId: handoff.handoffId };
    const stopRecovering = () => {
      if (recovering.get(threadId) === recovery) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    if (uncertain) recovering.set(threadId, recovery);
    const scope = scopeFor(thread);
    let replaceBundle = false;
    const attempt = Effect.gen(function* () {
      const projectId =
        handoff.sentScratch !== undefined
          ? undefined
          : (handoff.projectId ??
            (yield* remoteProject(
              scope,
              handoff.environmentId,
              thread,
              undefined,
              handoff.handoffId,
            )));
      // Resolved once and kept, so a restart mid-move lands in the same project.
      if (projectId !== undefined && handoff.projectId === undefined) {
        handoff = { ...handoff, projectId };
        yield* setHandoff(threadId, "departing", handoff, `project:${projectId}`).pipe(
          Effect.uninterruptible,
        );
      }
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        projectId === undefined || thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        projectId === undefined || handoff.confirmingImport === true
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
      // The saved bundle can outlive its checkout. Only extra branches need commit ids
      // missing from the saved state. Confirm those moves before rebuilding their bundle.
      const saved = replaceBundle || recovery.upload ? undefined : handoff.sentBundle;
      const confirmOnly = saved !== undefined && requested.length > 0;
      let scratch = handoff.sentScratch;
      const uploadScratch = Effect.gen(function* () {
        if (!project) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The No project folder is unavailable.",
          });
        }
        const archive = yield* HandoffScratch.pack(
          project.workspaceRoot,
          thread.worktreePath,
          tempDir,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Remember a replacement before POST. Shutdown can lose the reply to a stored archive.
        return yield* upload(
          scope,
          handoff.environmentId,
          archive,
          scratch === undefined
            ? undefined
            : (sentScratch) =>
                setHandoff(
                  threadId,
                  "departing",
                  { ...handoff, confirmingImport: true, sentScratch },
                  `replace-scratch:${sentScratch}`,
                ).pipe(Effect.uninterruptible),
        );
      });
      if (projectId === undefined && scratch === undefined) {
        scratch = yield* uploadScratch;
      }
      if (replaceBundle && cwd === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The checkout for this move is unavailable.",
        });
      }
      const packed =
        projectId === undefined || cwd === undefined || saved || recovery.upload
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
              );
      if (packed !== undefined) {
        if (replaceBundle) uncertain = true;
        const attachmentId = yield* upload(scope, handoff.environmentId, packed);
        const { branch, tip, snapshot, extras, lfs } = packed;
        recovery.upload = { bundle: { attachmentId, branch, tip, snapshot }, extras, lfs };
      }
      // Save a reusable replacement before import, even on a retry of a failed state write.
      // Bundles with extra branches still need their in-memory snapshot ids.
      if (
        handoff.confirmingImport &&
        recovery.upload?.extras.length === 0 &&
        recovery.upload.bundle.attachmentId !== handoff.sentBundle?.attachmentId
      ) {
        yield* setHandoff(
          threadId,
          "departing",
          { ...handoff, sentBundle: recovery.upload.bundle },
          `replace-bundle:${recovery.upload.bundle.attachmentId}`,
        ).pipe(Effect.uninterruptible);
      }
      const bundle =
        recovery.upload?.bundle ??
        (confirmOnly ? { ...saved, attachmentId: "confirm-only" } : saved);
      const extras = recovery.upload?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        handoff.continuationPrompt ??
        (bundle === undefined && scratch === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const lfsNotice = saved
        ? ` If the moved checkout or its subagent branches contain Git LFS pointers, follow this guidance. ${LFS_DOWNLOAD_GUIDANCE}`
        : recovery.upload?.lfs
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
        ...(scratch === undefined ? { projectId } : {}),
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
        Effect.suspend(() =>
          forwarding.call(
            scope,
            ProjectToolkit.tools.t3_thread_import,
            handoff.environmentId,
            scratch === undefined ? args : { ...args, scratch },
          ),
        );
      const group = thread.group;
      const sendImport = group
        ? importWith({ ...importArgs, group }).pipe(
            Effect.catchIf(
              (error) =>
                refusesArgument(error, "group") && !refusesArgument(error, "subagentBranches"),
              () => importWith(importArgs),
            ),
          )
        : importWith(importArgs);
      // Older importers treated a failed shell lookup as absence. Their workspace
      // refusals need an independent read of this exact move before releasing the source.
      const importThere = sendImport.pipe(
        Effect.catchIf(
          (failure) =>
            handoff.confirmingImport === true &&
            failure.code === "invalid_request" &&
            !ALREADY_IMPORTED_REFUSAL.test(failure.message),
          (failure) =>
            Effect.gen(function* () {
              // Git and submodule failures have variable messages. A non-pending id
              // can confirm an import but cannot prepare a new checkout.
              if (!isLegacyWorkspaceRefusal(failure.message)) {
                if (!bundle) return yield* failure;
                const probe = yield* Effect.result(
                  importWith({
                    ...importArgs,
                    bundle: { ...bundle, attachmentId: "confirm-only" },
                  }),
                );
                if (probe._tag === "Success") return probe.success;
                if (
                  probe.failure.code !== "invalid_request" ||
                  probe.failure.message !== NOT_PENDING
                )
                  return yield* failure;
              }
              const id = yield* importedThreadId(crypto, importArgs.source);
              const read = yield* Effect.result(
                forwarding.readThread(scope, handoff.environmentId, {
                  threadId: id,
                  limit: 1,
                  runLimit: 1,
                }),
              );
              const missing =
                read._tag === "Failure" &&
                read.failure.code === "thread_not_found" &&
                read.failure.message === `Thread ${id} is no longer available.`;
              return yield* new OrchestratorMcpFailure({
                code: missing ? "thread_not_found" : "orchestration_error",
                message: failure.message,
              });
            }),
        ),
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
            ...(scratch === undefined ? {} : { sentScratch: scratch }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, recovery))),
          Effect.uninterruptible,
        );
      }
      let reply = yield* Effect.result(importThere);
      // The receiver forgets pending upload owners on restart. A lost reply alone
      // must still confirm the saved upload, even when the source folder is gone.
      if (
        scratch !== undefined &&
        reply._tag === "Failure" &&
        (reply.failure.code === "invalid_request" || reply.failure.code === "thread_not_found") &&
        reply.failure.message === UPLOAD_OWNER_REFUSAL
      ) {
        // The replacement command is durable even if its import reply never arrived.
        const replaced = yield* receipts
          .getByCommandId(
            CommandId.make(
              `command:handoff:${threadId}:${handoff.handoffId}:replace-scratch:${scratch}`,
            ),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
            ),
          );
        const missing = reply.failure.code === "thread_not_found";
        if (Option.isSome(replaced)) {
          uncertain = !missing;
          return yield* fromRemote(reply.failure);
        }
        const replacement = yield* Effect.result(uploadScratch);
        if (replacement._tag === "Failure") {
          uncertain = handoff.confirmingImport === true && !missing;
          return yield* replacement.failure;
        }
        scratch = replacement.success;
        reply = yield* Effect.result(importThere);
      }
      if (reply._tag === "Success") return reply.success;
      if (
        bundle !== undefined &&
        (reply.failure.code === "thread_not_found" || reply.failure.code === "invalid_request") &&
        (confirmOnly
          ? reply.failure.message ===
            "The file must be a pending upload from t3_attachment_prepare_upload."
          : reply.failure.message === UPLOAD_OWNER_REFUSAL ||
            reply.failure.message === "The upload was not found. Upload it again.")
      ) {
        delete recovery.upload;
        // Only a confirmed miss lets a missing checkout end the move. A second
        // lost upload stays scheduled until the next sweep.
        uncertain =
          replaceBundle || !handoff.confirmingImport || reply.failure.code !== "thread_not_found";
        replaceBundle = true;
        return yield* fromRemote(reply.failure);
      }
      if (reply.failure.code !== "orchestration_error") {
        // On retry even a peer's invalid_request can precede the import lookup.
        uncertain =
          ALREADY_IMPORTED_REFUSAL.test(reply.failure.message) ||
          (handoff.confirmingImport === true && reply.failure.code !== "thread_not_found");
        return yield* fromRemote(reply.failure);
      }
      uncertain = true;
      return yield* importThere.pipe(Effect.mapError(() => fromRemote(reply.failure)));
    }).pipe(Effect.scoped, Effect.result);
    let result = yield* attempt;
    // Replace once per sweep. On the initial send the next sweep must read the persisted fence.
    if (replaceBundle && handoff.confirmingImport) {
      result = yield* attempt;
    }
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(threadId, "departing", {
        state: "failed",
        handoffId: handoff.handoffId,
        environmentId: handoff.environmentId,
        label: handoff.label,
        lastError: result.failure.message,
      });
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
    // Either upload may have landed before a reply was lost. Only now can we discard the other.
    const original = handoff.sentBundle?.attachmentId;
    const rebuilt = recovery.upload?.bundle.attachmentId;
    if (original && rebuilt && original !== rebuilt) {
      for (const attachmentId of result.success.created ? [original] : [original, rebuilt]) {
        yield* forwarding
          .call(scope, AttachmentToolkit.tools.t3_attachment_discard, handoff.environmentId, {
            attachmentId,
          })
          .pipe(Effect.ignore, Effect.forkIn(handoffs));
      }
    }
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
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
    return yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(Effect.sync(() => departing.delete(handoffId))),
    );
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
      const scratch =
        notGit &&
        records.thread.worktreePath !== null &&
        (yield* managedFolders.isScratchProject(records.thread.projectId));
      const source = notGit ? undefined : yield* repositoryHere(records.thread.projectId);
      const options = yield* Effect.forEach(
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
            if (scratch) return { ...destination, projectId: null, reason: null };
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProjects(
              scopeFor(records.thread),
              link.environmentId,
              source,
              link.cloudThreads === true,
            ).pipe(
              Effect.map((match) => ({ ...destination, ...match })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
      return { options, scratch };
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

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
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      const cloud = link.cloudThreads === true;
      // Resolved once and kept, so a restart mid-move lands in the same project. A cloud may
      // have to clone it first, which is part of the move and shows in its notice.
      const projectId =
        cloud && projectHint === undefined
          ? undefined
          : yield* remoteProject(scopeFor(thread), input.environmentId, thread, projectHint);
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some((run) =>
        ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
      );
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        projectId,
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (busy) {
          // The agent that asked is still in its turn, and a cloud move waits for one too;
          // anything else the user stops first.
          if (request === undefined && !cloud) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          // Its turn would start before the move could, and call it off.
          if (request === undefined && records.runs.some((run) => run.status === "queued")) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message is still queued in this thread. Remove it or let it run first.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request?.id);
          if (request === undefined) {
            yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
          }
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
          const { acceptedAt: _a, projectId: _p, continuationPrompt: _c, ...failed } = handoff;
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
        const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.getOrUndefined(snapshot)?.threadIds ?? [],
          (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamReactorEvents("lifecycle"),
          onSome: ({ snapshotSequence }) =>
            threads.streamReactorEvents("lifecycle", snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.updated" &&
                ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                  event.payload.status,
                )) ||
              // The sweep above skips archived threads, so their moves resume once unarchived.
              event.type === "thread.unarchived",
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

  return ThreadHandoff.of({ options, propose, start, cancel, adopt, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
