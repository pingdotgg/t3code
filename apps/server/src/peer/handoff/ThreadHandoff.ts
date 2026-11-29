import {
  CommandId,
  type EnvironmentId,
  type OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and git work. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only propose a move: the user accepts it and picks the machine. Accepted
 * mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments with a project of its repository. */
    readonly options: (threadId: ThreadId) => Effect.Effect<
      ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly projectId: ProjectId | null;
        readonly reason: string | null;
      }>,
      ThreadHandoffError
    >;
    /**
     * Asks the thread's user to move it, for an agent: nothing moves until a client answers
     * with `start`. `environmentId` is a suggestion the user may change.
     */
    readonly propose: (input: {
      readonly threadId: ThreadId | undefined;
      readonly environmentId?: EnvironmentId | undefined;
      readonly projectId?: ProjectId | undefined;
      readonly continuationPrompt?: string | undefined;
    }) => Effect.Effect<
      Extract<OrchestrationV2ThreadHandoff, { readonly state: "proposed" }>,
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. Accepting a proposal while its turn
     * still runs moves the thread once that turn ends. Returns the state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /** Declines a proposed move, or cancels one still waiting for the turn to end. */
    readonly cancel: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

/** A failure the other environment reported, carried as the move's own. */
const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({ reason: "failed", message: cause.message, cause });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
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
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** The project there with this thread's repository, or the one named. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities.resolve(here.workspaceRoot))?.canonicalKey;
    if (key === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread's project has no repository to match there. Pick the project there.",
      });
    }
    const listed = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100 })
      .pipe(Effect.mapError(fromRemote));
    const matches = listed.projects.filter(
      (project) => project.repositoryIdentity?.canonicalKey === key,
    );
    if (matches.length !== 1) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message:
          matches.length === 0
            ? `No project there has this repository (${key}). Add it there first.`
            : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      });
    }
    return matches[0]!.id;
  });

  /** The conversation as the thread there will see it. */
  const conversation = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["messages"], { messageRoles: ["user", "assistant"] }).pipe(
      Effect.map((records) =>
        records.messages
          .filter(
            (message) =>
              !message.streaming &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined &&
              message.text.trim() !== "",
          )
          .slice(-2_000)
          .map((message): OrchestratorMcpImportedMessage => ({
            role: message.role === "user" ? "user" : "assistant",
            text: message.text.slice(0, 200_000),
            createdAt: DateTime.formatIso(message.createdAt),
          })),
      ),
      Effect.mapError(
        () =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The conversation could not be read.",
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
        () =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The bundle could not be read.",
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
  const depart = Effect.fn("ThreadHandoff.depart")(function* (
    threadId: ThreadId,
    projectHint?: ProjectId | undefined,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(
        Effect.mapError(
          () =>
            new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." }),
        ),
      );
    const thread = records.thread;
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") return handoff;
    const scope = scopeFor(thread);
    const result = yield* Effect.gen(function* () {
      const projectId = yield* remoteProject(
        scope,
        handoff.environmentId,
        thread.projectId,
        projectHint,
      );
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          () =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
            }),
        ),
      );
      const packed =
        cwd === undefined
          ? undefined
          : yield* git.pack({ cwd, handoffId: handoff.handoffId, outDir: tempDir }).pipe(
              Effect.catchTags({
                // A thread outside git moves with its conversation only.
                HandoffNotARepositoryError: () => Effect.undefined,
              }),
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
              ),
            );
      const attachmentId =
        packed === undefined ? undefined : yield* upload(scope, handoff.environmentId, packed);
      return yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, {
          source: {
            environmentId: hereId,
            threadId,
            handoffId: handoff.handoffId,
          },
          projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          messages: yield* conversation(threadId),
          continuationPrompt: handoff.continuationPrompt ?? DEFAULT_CONTINUATION,
          ...(packed === undefined || attachmentId === undefined
            ? {}
            : {
                bundle: {
                  attachmentId,
                  branch: packed.branch,
                  tip: packed.tip,
                  snapshot: packed.snapshot,
                },
              }),
        })
        .pipe(Effect.mapError(fromRemote));
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      yield* setHandoff(
        threadId,
        "departing",
        {
          state: "failed",
          handoffId: handoff.handoffId,
          environmentId: handoff.environmentId,
          label: handoff.label,
          lastError: result.failure.message,
        },
        "failed",
      ).pipe(Effect.ignore);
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
    return departed;
  });

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(
          Effect.mapError(
            () =>
              new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." }),
          ),
        );
      const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
      return yield* Effect.forEach(
        listed,
        (link) =>
          link.status !== "reachable"
            ? Effect.succeed({
                environmentId: link.environmentId,
                label: link.label,
                projectId: null,
                reason:
                  link.status === "expired" ? "The link expired." : "Not answering right now.",
              })
            : remoteProject(
                scopeFor(records.thread),
                link.environmentId,
                records.thread.projectId,
                undefined,
              ).pipe(
                Effect.map((projectId) => ({
                  environmentId: link.environmentId,
                  label: link.label,
                  projectId,
                  reason: null,
                })),
                Effect.catch((error) =>
                  Effect.succeed({
                    environmentId: link.environmentId,
                    label: link.label,
                    projectId: null,
                    reason: error.message,
                  }),
                ),
              ),
        { concurrency: 4 },
      );
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (input) {
      if (input.threadId === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Pass threadId: this MCP client is not running inside a T3 thread.",
        });
      }
      const threadId = input.threadId;
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
      if (listed.length === 0) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "No environment is linked. Link one with t3_environment_link first.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : listed.find((candidate) => candidate.environmentId === input.environmentId);
      if (input.environmentId !== undefined && suggested === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "That environment is not linked. Omit environmentId to let the user pick, or see t3_environment_links.",
        });
      }
      // Fails now, while the asking agent can still say so, rather than in the user's card.
      const projectId =
        suggested === undefined
          ? undefined
          : yield* remoteProject(
              scopeFor(thread),
              suggested.environmentId,
              thread.projectId,
              input.projectId,
            );
      const proposed = {
        state: "proposed" as const,
        handoffId: (yield* random.uuidV4()).replaceAll("-", ""),
        ...(suggested === undefined || projectId === undefined
          ? {}
          : { environmentId: suggested.environmentId, label: suggested.label, projectId }),
        ...(input.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: input.continuationPrompt }),
      };
      yield* setHandoff(threadId, current, proposed, "proposed");
      return proposed;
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
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      const proposal = thread.handoff?.state === "proposed" ? thread.handoff : undefined;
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
        (proposal?.environmentId === input.environmentId ? proposal.projectId : undefined);
      yield* remoteProject(scopeFor(thread), input.environmentId, thread.projectId, projectHint);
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
        ...(proposal?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: proposal.continuationPrompt }),
      };
      if (busy) {
        // The agent that asked is still in its turn; anything else the user stops first.
        if (proposal === undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The thread is running a turn. Stop it, then move it.",
          });
        }
        const pending: OrchestrationV2ThreadHandoff = {
          state: "pending",
          ...base,
          ...(projectHint === undefined ? {} : { projectId: projectHint }),
          acceptedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* setHandoff(input.threadId, current, pending, "pending");
        return pending;
      }
      yield* setHandoff(input.threadId, current, { state: "departing", ...base }, "departing");
      return (yield* depart(input.threadId, projectHint)) ?? { state: "departing", ...base };
    },
  );

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (handoff?.state !== "proposed" && handoff?.state !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(threadId, handoff.state, null, "cancel", handoff.handoffId);
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
        messageRoles: ["user"],
      });
      const handoff = records.thread.handoff;
      if (handoff === undefined) return;
      if (handoff.state === "pending") {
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
        const { acceptedAt: _accepted, projectId: _project, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId, handoff.state === "pending" ? handoff.projectId : undefined).pipe(
          Effect.ignoreCause({ log: true }),
        );
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        const shells = yield* projections.getShellSnapshot().pipe(
          Effect.map((snapshot) => snapshot.threads),
          Effect.orElseSucceed(() => []),
        );
        yield* Effect.forEach(
          shells.filter(
            (shell) => shell.handoff?.state === "pending" || shell.handoff?.state === "departing",
          ),
          (shell) => settle(shell.id),
          { discard: true },
        );
        yield* threads.streamStoredEvents.pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                stored.event.payload.status,
              ),
          ),
          Stream.runForEach((stored) => settle(stored.event.threadId)),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({ options, propose, start, cancel, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
