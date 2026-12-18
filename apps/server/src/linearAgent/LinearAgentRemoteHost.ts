/**
 * The Linear agent's host seam for a chat that runs on a linked environment: the same actions the
 * session handler and the mirror use on this machine, done over the link's MCP tools, with the
 * thread read through the thread relay. The linked machine needs no Linear setup: this machine
 * holds the tokens and talks to Linear, and only ever asks the other one to run a chat.
 */
import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  Project,
  type RuntimeMode,
  SourceControlCloneRepositoryResult,
  ThreadId,
  type OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeOS from "node:os";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  hostEventFromDomainEvent,
  IssueAgentHostError,
  type HostEvent,
  type HostLaunchRequest,
  type HostProject,
  type IssueAgentHostApi,
} from "../issueAgent/IssueAgentHost.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import {
  cloneDestination,
  isCandidateLink,
  parseWorkerIds,
  WORKERS_CONFIG,
  type Machine,
} from "./LinearAgentPlacement.ts";
import { LinearAgentStore } from "./LinearAgentStore.ts";
import { MIRRORED_ITEM_TYPES } from "./threadMirror.ts";
import { snapshotToHostThread } from "./remoteThread.ts";

/** What a session's actions need, whether its chat runs here or on a linked environment. */
export type SessionHost = Pick<
  IssueAgentHostApi,
  "sendMessage" | "interrupt" | "respondApproval" | "respondInput" | "openUrl" | "readThread"
>;

/**
 * A launch that failed. `nothing-ran` means no work started there, so another machine may take
 * it; `unknown` means the request may have arrived, so only the same machine may be asked again.
 */
export class RemoteLaunchError extends Schema.TaggedError<RemoteLaunchError>()(
  "RemoteLaunchError",
  {
    message: Schema.String,
    outcome: Schema.Literals(["nothing-ran", "unknown"]),
  },
) {}

/** A project's repository here, which another machine finds by its key or clones. */
export interface Repository {
  /** The repository identity's canonical key, lower-cased: the same repository on any machine. */
  readonly key: string;
  readonly remoteUrl: string;
  readonly name: string;
}

export class LinearAgentRemoteHost extends Context.Service<
  LinearAgentRemoteHost,
  {
    /**
     * Of `environmentIds`, the machines that can take a new chat now, in that order: reachable,
     * not expired and linked with full access. Empty, without asking any peer, for none.
     */
    readonly candidates: (
      environmentIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<Machine>>;
    /** The environments selected to take Linear work, as the setting holds them. */
    readonly selected: Effect.Effect<ReadonlyArray<string>>;
    /** The repository of the folder, or null when it has none another machine could clone. */
    readonly repositoryOf: (folder: string) => Effect.Effect<Repository | null>;
    /** Finds or clones the project there, then launches the chat in a worktree on the issue's branch. */
    readonly launchChat: (input: {
      readonly machine: Machine;
      readonly request: HostLaunchRequest;
      /** The project here, whose repository is found or cloned there. */
      readonly project: HostProject;
      readonly repository: Repository;
      /** The mode after this machine's policy clamp; the chat there never runs above it. */
      readonly runtimeMode: RuntimeMode;
      /** An earlier launch of this session may have reached the machine: no failure is "nothing ran". */
      readonly resumed: boolean;
    }) => Effect.Effect<{ readonly threadId: string }, RemoteLaunchError>;
    /** The actions of a session pinned to `environmentId`. */
    readonly forEnvironment: (environmentId: string) => SessionHost;
    /** A thread's events there, for as long as the stream is run; reconnects when it drops. */
    readonly watch: (environmentId: string, threadId: string) => Stream.Stream<HostEvent>;
    /** The link's label, or null when the environment is no longer linked. */
    readonly label: (environmentId: string) => Effect.Effect<string | null>;
  }
>()("t3/linearAgent/LinearAgentRemoteHost") {}

// A lost watch is retried soon, then less often while the machine stays away; the sweep still reads.
const RECONNECT = Schedule.min([Schedule.exponential("10 seconds"), Schedule.spaced("5 minutes")]);
const LIST_PAGE = 100;

// Calls that manage projects and send messages do not depend on the chat's own mode; the link's
// access, which is full here, is what holds them.
const MANAGEMENT_LIMITS = { runtimeMode: "full-access", interactionMode: "default" } as const;

const ProjectList = Schema.Struct({
  projects: Schema.Array(Project),
  nextCursor: Schema.NullOr(NonNegativeInt),
});
const Launched = Schema.Struct({ threadId: ThreadId });
const Created = Schema.Struct({ id: ProjectId });
const Interrupted = Schema.Struct({
  runId: Schema.NullOr(Schema.String),
  status: Schema.String,
});

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const relay = yield* PeerThreadRelay.PeerThreadRelay;
  const resolveBase = (yield* PublicAccess.PublicAccess).resolveUrl;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const repositories = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const projectLocks = yield* KeyedLock.make<string>();

  const selected: LinearAgentRemoteHost["Service"]["selected"] = store
    .getConfig(WORKERS_CONFIG)
    .pipe(Effect.map(parseWorkerIds));

  const labelOf = Effect.fn("LinearAgentRemoteHost.label")(function* (environmentId: string) {
    const link = yield* links
      .get(EnvironmentId.make(environmentId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(link) ? link.value.label : null;
  });

  const candidates: LinearAgentRemoteHost["Service"]["candidates"] = Effect.fn(
    "LinearAgentRemoteHost.candidates",
  )(function* (ids) {
    if (ids.length === 0 || links.disabled !== undefined) return [];
    const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    return ids.flatMap((id) => {
      const link = listed.find((candidate) => candidate.environmentId === id);
      return link !== undefined && isCandidateLink(link)
        ? [{ environmentId: id, label: link.label }]
        : [];
    });
  });

  // The project's cached identity reads blank when cold, so it is resolved here.
  const repositoryOf: LinearAgentRemoteHost["Service"]["repositoryOf"] = Effect.fn(
    "LinearAgentRemoteHost.repositoryOf",
  )(function* (folder) {
    const identity = yield* repositories.resolve(folder);
    if (identity === null) return null;
    return {
      key: identity.canonicalKey.toLowerCase(),
      remoteUrl: identity.locator.remoteUrl,
      name: identity.name ?? identity.canonicalKey.split("/").at(-1) ?? identity.canonicalKey,
    };
  });

  /** A failure the person reading Linear can act on, naming the machine. */
  const describe = (label: string, failure: OrchestratorMcpFailure) =>
    PeerMcpClient.outcomeUnknown(failure)
      ? `${label} may have started it, but its answer did not arrive. Reply to try again: it will not start twice.`
      : failure.message.includes("unreachable") ||
          failure.message.includes("offline") ||
          failure.message.includes("did not answer") ||
          failure.message.includes("did not start a session")
        ? `${label} is unreachable; try again when it is back.`
        : `${label}: ${failure.message}`;

  const failureText = Effect.fn("LinearAgentRemoteHost.failureText")(function* (
    environmentId: string,
    failure: OrchestratorMcpFailure,
  ) {
    return describe((yield* labelOf(environmentId)) ?? environmentId, failure);
  });

  const listProjects = Effect.fn("LinearAgentRemoteHost.listProjects")(function* (
    environmentId: EnvironmentId,
  ) {
    const found: Array<(typeof ProjectList.Type)["projects"][number]> = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: typeof ProjectList.Type = yield* peers.call({
        environmentId,
        tool: "t3_project_list",
        arguments: { cursor, limit: LIST_PAGE },
        limits: MANAGEMENT_LIMITS,
        success: ProjectList,
      });
      found.push(...page.projects);
      cursor = page.nextCursor;
    }
    return found;
  });

  /** The machine's project for the repository, cloned and registered there when it has none. */
  const ensureProject = Effect.fn("LinearAgentRemoteHost.ensureProject")(function* (
    machine: Machine,
    project: HostProject,
    repository: Repository,
  ) {
    const environmentId = EnvironmentId.make(machine.environmentId);
    return yield* projectLocks
      .withLock(
        `${machine.environmentId}\n${repository.key}`,
        Effect.gen(function* () {
          const existing = (yield* listProjects(environmentId)).find(
            (candidate) =>
              candidate.deletedAt === null &&
              (candidate.archivedAt ?? null) === null &&
              candidate.repositoryIdentity?.canonicalKey.toLowerCase() === repository.key,
          );
          if (existing !== undefined) return existing.id;
          const cloned = yield* peers.call({
            environmentId,
            tool: "t3_project_clone",
            arguments: {
              remoteUrl: repository.remoteUrl,
              destinationPath: cloneDestination({
                folder: project.folder,
                home: NodeOS.homedir(),
                name: repository.name,
              }),
            },
            limits: MANAGEMENT_LIMITS,
            success: SourceControlCloneRepositoryResult,
          });
          const created = yield* peers.call({
            environmentId,
            tool: "t3_project_create",
            arguments: { title: project.name, workspaceRoot: cloned.cwd },
            limits: MANAGEMENT_LIMITS,
            success: Created,
          });
          return created.id;
        }),
      )
      .pipe(
        Effect.catchTags({
          OrchestratorMcpFailure: (failure) =>
            Effect.fail(new IssueAgentHostError({ message: describe(machine.label, failure) })),
        }),
      );
  });

  const launchChat: LinearAgentRemoteHost["Service"]["launchChat"] = Effect.fn(
    "LinearAgentRemoteHost.launchChat",
  )(function* ({ machine, request, project, repository, runtimeMode, resumed }) {
    const failed = (message: string, unknown: boolean) =>
      new RemoteLaunchError({ message, outcome: resumed || unknown ? "unknown" : "nothing-ran" });
    const projectId = yield* ensureProject(machine, project, repository).pipe(
      Effect.mapError((error) => failed(error.message, false)),
    );
    const once = peers
      .call({
        environmentId: EnvironmentId.make(machine.environmentId),
        tool: "t3_thread_launch",
        arguments: {
          projectId,
          title: `${request.issue.identifier}: ${request.issue.title}`,
          message: request.prompt,
          runtimeMode,
          interactionMode: "default",
          workspaceStrategy: {
            type: "worktree",
            baseRef: "HEAD",
            ...(request.issue.branchName === "" ? {} : { branch: request.issue.branchName }),
          },
          // The same key every time, so a redelivered webhook or the retry below finds the thread.
          clientRequestId: `linear-agent:launch:${request.sessionId}`,
        },
        limits: { runtimeMode, interactionMode: "default" },
        success: Launched,
      })
      .pipe(
        Effect.mapError((failure) =>
          failed(describe(machine.label, failure), PeerMcpClient.outcomeUnknown(failure)),
        ),
      );
    // The retry follows a request that may have arrived, so its failure cannot mean "nothing ran".
    const launched = yield* once.pipe(
      Effect.catchIf(
        (error) => error.outcome === "unknown",
        () => once.pipe(Effect.mapError((error) => failed(error.message, true))),
      ),
    );
    return { threadId: launched.threadId };
  });

  const forEnvironment: LinearAgentRemoteHost["Service"]["forEnvironment"] = (id) => {
    const environmentId = EnvironmentId.make(id);
    const call = <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Record<string, unknown>,
      success: S,
    ) =>
      peers
        .call({ environmentId, tool, arguments: args, limits: MANAGEMENT_LIMITS, success })
        .pipe(
          Effect.catch((failure) =>
            failureText(id, failure).pipe(
              Effect.flatMap((message) => Effect.fail(new IssueAgentHostError({ message }))),
            ),
          ),
        );

    return {
      sendMessage: Effect.fn("LinearAgentRemoteHost.sendMessage")(function* (input) {
        yield* call(
          "t3_thread_send",
          { threadId: input.threadId, message: input.text, mode: "auto" },
          Schema.Unknown,
        );
      }),
      interrupt: Effect.fn("LinearAgentRemoteHost.interrupt")(function* (threadId) {
        const result = yield* call(
          "t3_thread_interrupt",
          { threadId, reason: "Stopped from Linear" },
          Interrupted,
        );
        return { runId: result.status === "interrupt_requested" ? result.runId : null };
      }),
      // t3_pending_request answers questions only: an approval is the machine's own to give.
      respondApproval: Effect.fn("LinearAgentRemoteHost.respondApproval")(function* () {
        const label = (yield* labelOf(id)) ?? id;
        return yield* new IssueAgentHostError({
          message: `${label} runs this chat, and a permission request can only be approved in J4 Code there.`,
        });
      }),
      respondInput: Effect.fn("LinearAgentRemoteHost.respondInput")(function* (input) {
        yield* call(
          "t3_pending_request",
          {
            action: "respond",
            threadId: input.threadId,
            requestId: input.requestId,
            answers: { [input.questionId ?? "answer"]: input.answer },
          },
          Schema.Unknown,
        );
      }),
      openUrl: Effect.fn("LinearAgentRemoteHost.openUrl")(function* (threadId) {
        const base = yield* resolveBase;
        if (Option.isNone(base)) return null;
        // The linked view of this machine's web, which reads the thread over the link.
        const segments = [yield* environment.getEnvironmentId, id, threadId];
        return `${base.value}/linked/${segments.map(encodeURIComponent).join("/")}`;
      }),
      readThread: Effect.fn("LinearAgentRemoteHost.readThread")(
        function* (threadId, _issueIdentifier, itemsFor) {
          const first = yield* relay
            .subscribe({ environmentId, threadId: ThreadId.make(threadId) })
            .pipe(
              Stream.filter((item) => item.kind === "snapshot"),
              Stream.take(1),
              Stream.runCollect,
              Effect.map((items) => items[0]),
            );
          if (first === undefined || first.kind !== "snapshot") return null;
          return snapshotToHostThread(first.projection, MIRRORED_ITEM_TYPES, itemsFor);
        },
        (effect) =>
          effect.pipe(
            Effect.catchTags({
              PeerLinkThreadReadError: (error) =>
                error.reason === "thread_not_found"
                  ? Effect.succeed(null)
                  : labelOf(id).pipe(
                      Effect.flatMap((label) =>
                        Effect.fail(
                          new IssueAgentHostError({
                            message:
                              error.reason === "unreachable"
                                ? `${label ?? id} is unreachable; try again when it is back.`
                                : `${label ?? id}: ${error.message}`,
                          }),
                        ),
                      ),
                    ),
            }),
          ),
      ),
    };
  };

  const watch: LinearAgentRemoteHost["Service"]["watch"] = (id, threadId) =>
    relay
      // Only what changed matters here: the read that follows takes the snapshot.
      .subscribe({
        environmentId: EnvironmentId.make(id),
        threadId: ThreadId.make(threadId),
        acceptCompactTurnItems: true,
      })
      .pipe(
        Stream.map((item): HostEvent | null =>
          item.kind === "event"
            ? hostEventFromDomainEvent(item.event)
            : // A fresh snapshot after a reconnect may hold what the gap missed.
              item.kind === "snapshot"
              ? { kind: "thread", threadId }
              : null,
        ),
        Stream.filter((event): event is HostEvent => event !== null),
        // The relay ends every stream with a failure when the peer closes it, and so does a lost link.
        Stream.retry(RECONNECT),
        Stream.catchCause(() => Stream.empty),
      );

  return LinearAgentRemoteHost.of({
    candidates,
    selected,
    repositoryOf,
    launchChat,
    forEnvironment,
    watch,
    label: labelOf,
  });
});

/**
 * Needs LinearAgentStore, PeerLinks, PeerMcpClient, PeerThreadRelay, PublicAccess,
 * RepositoryIdentityResolver and ServerEnvironmentIdentity.
 */
export const layer = Layer.effect(LinearAgentRemoteHost, make);
