// oxlint-disable-next-line effecttsgo/node-builtin-import -- The projections are synchronous, so the digest must be too.
import * as NodeCrypto from "node:crypto";

import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { GuestShareView, GuestThreadModel } from "@t3tools/contracts/guestStream";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";

import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";

// Stands in for paths and refs the schema requires but the guest page never reads.
const HIDDEN = ".";
const GUEST_PROJECT_ID = ProjectId.make("guest");

const guestPullRequestWatch = (watch: ThreadPullRequestWatch): ThreadPullRequestWatch => ({
  startedAt: watch.startedAt,
  headSha: null,
  failedChecks: [],
  passed: watch.passed,
  passedChecks: [],
  remarksThrough: watch.remarksThrough,
  remarkIds: [],
  conflicting: watch.conflicting,
  wakes: watch.wakes,
  ...(watch.checksPending === undefined ? {} : { checksPending: watch.checksPending }),
  ...(watch.until === undefined ? {} : { until: watch.until }),
});

// The working indicator reads a link's source, state and watch. A keyed digest stands in for the
// repository, so an update still replaces the link it belongs to and a guest cannot confirm a guess.
const PULL_REQUEST_DIGEST_KEY = NodeCrypto.randomBytes(32);
const guestPullRequestLink = (link: ThreadPullRequestLink): ThreadPullRequestLink => ({
  host: HIDDEN,
  repository: NodeCrypto.createHmac("sha256", PULL_REQUEST_DIGEST_KEY)
    .update(threadPullRequestKeyOf(link))
    .digest("hex"),
  number: link.number,
  url: HIDDEN,
  source: link.source,
  linkedAt: link.linkedAt,
  snapshot:
    link.snapshot === null
      ? null
      : {
          state: link.snapshot.state,
          title: HIDDEN,
          headBranch: HIDDEN,
          baseBranch: HIDDEN,
          isDraft: link.snapshot.isDraft,
          updatedAt: link.snapshot.updatedAt,
          syncedAt: link.snapshot.syncedAt,
        },
  stack: null,
  ...(link.watch === undefined ? {} : { watch: guestPullRequestWatch(link.watch) }),
});

// Listed field by field, so a field added to the thread stays the owner's until it is added here.
// The shared thread is its own root, so it names no project or thread outside the share.
const guestThread = (thread: OrchestrationV2AppThread): OrchestrationV2AppThread => ({
  createdBy: thread.createdBy,
  creationSource: thread.creationSource,
  id: thread.id,
  projectId: GUEST_PROJECT_ID,
  title: thread.title,
  providerInstanceId: thread.providerInstanceId,
  modelSelection: thread.modelSelection,
  runtimeMode: thread.runtimeMode,
  interactionMode: thread.interactionMode,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: thread.activeProviderThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread.id },
  forkedFrom: null,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  archivedAt: thread.archivedAt,
  deletedAt: thread.deletedAt,
  settledOverride: thread.settledOverride,
  settledAt: thread.settledAt,
  lastVisitedAt: thread.lastVisitedAt,
  ...(thread.guestShare === undefined ? {} : { guestShare: thread.guestShare }),
  ...(thread.pullRequests === undefined
    ? {}
    : { pullRequests: thread.pullRequests.map(guestPullRequestLink) }),
});

const guestProviderSession = (
  session: OrchestrationV2ProviderSession,
): OrchestrationV2ProviderSession => ({ ...session, cwd: HIDDEN, extensionStatuses: [] });

// Pi's native thread id is its session file's path. The ref stays, because a thread without one can
// read as a queued placeholder.
const guestNativeThreadRef = (ref: OrchestrationV2ProviderRef): OrchestrationV2ProviderRef => ({
  driver: ref.driver,
  nativeId: null,
  strength: ref.strength,
});

// Cursor keeps its workspace path in the metadata.
const guestProviderThread = (
  thread: OrchestrationV2ProviderThread,
): OrchestrationV2ProviderThread => {
  const modelSelection = thread.nativeMetadata?.modelSelection;
  return {
    ...thread,
    nativeThreadRef:
      thread.nativeThreadRef === null ? null : guestNativeThreadRef(thread.nativeThreadRef),
    nativeMetadata: modelSelection === undefined ? null : { modelSelection },
  };
};

const guestProviderTurn = ({
  nativeThreadRef: _nativeThreadRef,
  ...turn
}: OrchestrationV2ProviderTurn): OrchestrationV2ProviderTurn => turn;

const guestRunAttempt = ({
  nativeThreadId: _nativeThreadId,
  ...attempt
}: OrchestrationV2RunAttempt): OrchestrationV2RunAttempt => attempt;

const guestWorkspacePreparation = (
  preparation: OrchestrationV2ThreadLaunchWorkspaceStrategy,
): OrchestrationV2ThreadLaunchWorkspaceStrategy => {
  switch (preparation.type) {
    case "root":
      return { type: "root" };
    case "existing_worktree":
      return { type: "existing_worktree", worktreePath: HIDDEN };
    case "worktree":
      return { type: "worktree", baseRef: HIDDEN };
  }
};
const guestRun = ({
  workspacePreparation,
  outputSchema: _outputSchema,
  output: _output,
  ...run
}: OrchestrationV2Run): OrchestrationV2Run =>
  workspacePreparation === undefined
    ? run
    : { ...run, workspacePreparation: guestWorkspacePreparation(workspacePreparation) };

/**
 * The thread as its guest's stream sends it: without the owner's branches or paths on disk, and
 * without the records the guest page never reads. Apply it before the wire encoding, which blanks
 * timeline text that a record in the same stream repeats.
 */
export function projectThreadProjectionForGuest(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    thread: guestThread(projection.thread),
    runs: projection.runs.map(guestRun),
    attempts: projection.attempts.map(guestRunAttempt),
    subagents: [],
    providerSessions: projection.providerSessions.map(guestProviderSession),
    providerThreads: projection.providerThreads.map(guestProviderThread),
    providerTurns: projection.providerTurns.map(guestProviderTurn),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
  };
}

/**
 * A live event as its guest's stream sends it, or null when the guest page has no use for it; see
 * projectThreadProjectionForGuest. Every type is listed, so a new one needs a decision.
 */
export function projectDomainEventForGuest(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent | null {
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.pinned":
    case "thread.auto-settle-set":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.visited":
    case "thread.marked-unread":
    case "thread.metadata-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
      return { ...event, payload: guestThread(event.payload) };
    case "thread.pull-request-link-updated":
      return { ...event, payload: guestPullRequestLink(event.payload) };
    case "run.created":
    case "run.updated":
      return { ...event, payload: guestRun(event.payload) };
    case "provider-session.attached":
    case "provider-session.updated":
      return { ...event, payload: guestProviderSession(event.payload) };
    case "provider-thread.updated":
      return { ...event, payload: guestProviderThread(event.payload) };
    case "run-attempt.created":
    case "run-attempt.updated":
      return { ...event, payload: guestRunAttempt(event.payload) };
    case "provider-turn.updated":
      return { ...event, payload: guestProviderTurn(event.payload) };
    case "run.background-work-cancelled":
    case "node.updated":
    case "provider-session.detached":
    case "runtime-request.updated":
    case "message.updated":
    case "plan.updated":
    case "turn-item.updated":
      return event;
    case "thread.visit-recorded":
    case "run.output-submitted":
    case "subagent.updated":
    case "checkpoint-scope.created":
    case "checkpoint.captured":
    case "checkpoint.rollback-requested":
    case "context-handoff.updated":
    case "context-transfer.created":
    case "context-transfer.updated":
      return null;
  }
}

/** The thread's model as the owner's composer labels it, from the configured providers. */
export function guestThreadModel(
  selection: OrchestrationV2AppThread["modelSelection"],
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>,
): GuestThreadModel {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === selection.model);
  return {
    driver: provider?.driver ?? null,
    name: model?.name ?? selection.model,
    ...(model?.shortName === undefined ? {} : { shortName: model.shortName }),
    ...(model?.subProvider === undefined ? {} : { subProvider: model.subProvider }),
  };
}

/** The share as its guest sees it, or null before the guest has joined. */
export function guestShareView(
  thread: OrchestrationV2AppThread,
  model: GuestThreadModel,
): GuestShareView | null {
  const share = thread.guestShare;
  if (!share || share.guestName === null) return null;
  return {
    shareId: share.id,
    title: thread.title,
    guestName: share.guestName,
    expiresAt: share.expiresAt,
    messages: share.messages,
    model,
  };
}
