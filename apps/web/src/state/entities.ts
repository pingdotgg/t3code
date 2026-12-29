import type * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { msg } from "gt-react";
import { delegatedChildIsWorking } from "@t3tools/client-runtime/state/models";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentProject,
  EnvironmentThread,
  EnvironmentThreadShell,
  EnvironmentThreadOutline,
  EnvironmentThreadStructure,
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_THREAD_HISTORY_META,
  type EnvironmentThreadStatus,
  type ThreadHistoryMeta,
  type ThreadSyncError,
} from "@t3tools/client-runtime/state/threads";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2RemoteTaskChild,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentProjects } from "./projects";
import { useEnvironmentQuery } from "./query";
import { environmentPresentations } from "./presentation";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import {
  allEnvironmentProjectSnapshotsReadyAtom,
  allEnvironmentShellsBootstrappedAtom,
} from "./shell";
import { environmentThreadDetails, environmentThreadShells, threadFamilies } from "./threads";
import { waitForAtomValue } from "./waitForAtomValue";
import { translatableError } from "@t3tools/client-runtime/errors";
import {
  hasAnyThreadSubagents,
  hasSettledDelegatedChild,
} from "@t3tools/client-runtime/state/thread-subagents";
import { quietThreadShellList, threadFamilyRead } from "@t3tools/client-runtime/state/threads";

const EMPTY_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_VISIBLE_TURN_ITEMS: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = Object.freeze([]);

const EMPTY_PROJECT_ATOM = Atom.make<EnvironmentProject | null>(null).pipe(
  Atom.withLabel("web-project:empty"),
);
const EMPTY_THREAD_REFS_ATOM = Atom.make(EMPTY_THREAD_REFS).pipe(
  Atom.withLabel("web-thread-refs:empty"),
);
const EMPTY_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-thread-shells:empty"));
const EMPTY_FORUM_PEER_SHELLS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_FORUM_PEER_SHELLS_ATOM = Atom.make(EMPTY_FORUM_PEER_SHELLS).pipe(
  Atom.withLabel("web-forum-peer-shells:empty"),
);

function sameForumPeerShell(
  previous: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
): boolean {
  return (
    previous.id === next.id &&
    previous.status === next.status &&
    previous.activityRunStatus === next.activityRunStatus &&
    previous.activityRunStartedAt === next.activityRunStartedAt &&
    previous.latestRunRequestedAt === next.latestRunRequestedAt &&
    previous.latestRunStartedAt === next.latestRunStartedAt &&
    previous.latestRunCompletedAt === next.latestRunCompletedAt &&
    previous.blockedOnThreadWait === next.blockedOnThreadWait &&
    previous.lastError === next.lastError &&
    previous.itemCount > 0 === next.itemCount > 0
  );
}

const forumPeerShellsAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  const prefix = ref.threadId.startsWith("forum:room:")
    ? `forum:peer:${ref.threadId.slice("forum:room:".length)}:`
    : null;
  let previous: ReadonlyArray<OrchestrationV2ThreadShell> = EMPTY_FORUM_PEER_SHELLS;
  return Atom.make((get) => {
    if (prefix === null) return EMPTY_FORUM_PEER_SHELLS;
    const next = get(environmentThreadShells.threadShellsAtom)
      .filter(
        (shell) => shell.environmentId === ref.environmentId && shell.source.id.startsWith(prefix),
      )
      .map((shell) => shell.source);
    if (next.length === 0) {
      previous = EMPTY_FORUM_PEER_SHELLS;
      return previous;
    }
    if (
      previous.length === next.length &&
      previous.every((item, index) => sameForumPeerShell(item, next[index]!))
    ) {
      return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-forum-peer-shells:${key}`));
});

/** Live status shells for an All Hands room's `forum:peer:<hash>:*` participants. */
export function useForumPeerShells(
  roomRef: ScopedThreadRef | null,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return useAtomValue(
    roomRef === null ? EMPTY_FORUM_PEER_SHELLS_ATOM : forumPeerShellsAtomFamily(threadKey(roomRef)),
  );
}

const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-thread-shell:empty"),
);
const EMPTY_THREAD_WORKSPACE_ATOM = Atom.make(null).pipe(
  Atom.withLabel("web-thread-workspace:empty"),
);
const EMPTY_THREAD_PROJECTION_ATOM = Atom.make<EnvironmentThread | null>(null).pipe(
  Atom.withLabel("web-thread-projection:empty"),
);
const EMPTY_THREAD_STATUS_ATOM = Atom.make<EnvironmentThreadStatus>("empty").pipe(
  Atom.withLabel("web-thread-status:empty"),
);
const EMPTY_VISIBLE_TURN_ITEMS_ATOM = Atom.make(EMPTY_VISIBLE_TURN_ITEMS).pipe(
  Atom.withLabel("web-thread-visible-turn-items:empty"),
);
const EMPTY_CHECKPOINT_SUMMARIES_ATOM = Atom.make<ReadonlyArray<ThreadCheckpointSummary>>(
  Object.freeze([]),
).pipe(Atom.withLabel("web-thread-checkpoint-summaries:empty"));
const EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM = Atom.make<string | null>(null).pipe(
  Atom.withLabel("web-assistant-message-text:empty"),
);
const EMPTY_LAST_VISITED_AT_ATOM = Atom.make<DateTime.Utc | null>(null).pipe(
  Atom.withLabel("web-thread-last-visited:empty"),
);
const EMPTY_THREAD_ERROR_ATOM = Atom.make<ThreadSyncError | null>(null).pipe(
  Atom.withLabel("web-thread-error:empty"),
);
const EMPTY_UPDATED_AT_ATOM = Atom.make<DateTime.Utc | null>(null).pipe(
  Atom.withLabel("web-thread-updated-at:empty"),
);
const EMPTY_THREAD_HISTORY_ATOM = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META).pipe(
  Atom.withLabel("web-thread-history:empty"),
);

export function useThreadRefs(enabled = true): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(enabled ? environmentThreadShells.threadRefsAtom : EMPTY_THREAD_REFS_ATOM);
}

export function useEnvironmentThreadRefs(
  environmentId: EnvironmentId | null,
): ReadonlyArray<ScopedThreadRef> {
  return useAtomValue(
    environmentId === null
      ? EMPTY_THREAD_REFS_ATOM
      : environmentThreadShells.environmentThreadRefsAtom(environmentId),
  );
}

export function useProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(environmentProjects.projectsAtom);
}

/**
 * Providers and host pressure are left out; read them with `useEnvironmentProviders()` and
 * `environmentHostPressureAtom`.
 */
export function useServerConfigs() {
  return useAtomValue(environmentPresentations.serverConfigsAtom);
}

function sameEnvironmentIdSet(
  previous: ReadonlySet<EnvironmentId>,
  next: ReadonlySet<EnvironmentId>,
): boolean {
  if (previous.size !== next.size) return false;
  const previousValues = previous.values();
  for (const id of next) {
    if (previousValues.next().value !== id) return false;
  }
  return true;
}

const serverConfigEnvironmentIdsAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>(get(environmentPresentations.serverConfigsAtom).keys());
  const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
  return previous !== null && sameEnvironmentIdSet(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-server-config-environment-ids"));

const projectOrganizationEnvironmentIdsAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>();
  for (const [environmentId, config] of get(environmentPresentations.serverConfigsAtom)) {
    if (config.environment.capabilities.projectOrganization === true) {
      next.add(environmentId);
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
  return previous !== null && sameEnvironmentIdSet(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-project-organization-environment-ids"));

/** Enabled environments whose server config has loaded; skips unrelated config pushes. */
export function useServerConfigEnvironmentIds(): ReadonlySet<EnvironmentId> {
  return useAtomValue(serverConfigEnvironmentIdsAtom);
}

/** Enabled environments whose server supports pinning and archiving projects. */
export function useProjectOrganizationEnvironmentIds(): ReadonlySet<EnvironmentId> {
  return useAtomValue(projectOrganizationEnvironmentIdsAtom);
}

/** Whether any connected environment is hiding tagged threads right now. */
export function useAnyEnvironmentHiding(): boolean {
  return useAtomValue(environmentThreadShells.anyEnvironmentHidingAtom);
}

/** Keys of threads the tag filter hides from display, by `threadKey`. */
export function useHiddenThreadKeys(): ReadonlySet<string> {
  return useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
}

/** Thread shells minus those the tag filter hides, for lists that show threads to the user. */
export function useVisibleThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.visibleThreadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

// Only the scheduled task destination picker reads this, so it reseeds from live rows on each open.
const destinationThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
);

/** Visible thread shells held through streaming ticks and recorded opens while `enabled`. */
export function useDestinationThreadShells(
  enabled: boolean,
): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(enabled ? destinationThreadShellsAtom : EMPTY_THREAD_SHELLS_ATOM);
}

// Only the command palette reads this, and it mounts only while open, so it reseeds from live
// rows on each open. It ranks Recent Threads by recorded opens, so it follows them.
const paletteThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
  { followOpens: true },
);

/** Visible thread shells held through streaming ticks while mounted. */
export function usePaletteThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(paletteThreadShellsAtom);
}

export function useThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    enabled ? environmentThreadShells.threadShellsAtom : EMPTY_THREAD_SHELLS_ATOM,
  );
}

export function useAllEnvironmentShellsBootstrapped(): boolean {
  return useAtomValue(allEnvironmentShellsBootstrappedAtom);
}

export function useAllEnvironmentProjectSnapshotsReady(): boolean {
  return useAtomValue(allEnvironmentProjectSnapshotsReadyAtom);
}

/** Tasks linked environments run for a listed thread, by thread key; lists show them under it. */
export function useDelegatedUnderParent(): ReadonlySet<string> {
  return useAtomValue(environmentThreadShells.delegatedUnderParentAtom);
}

export function useProject(ref: ScopedProjectRef | null): EnvironmentProject | null {
  return useAtomValue(ref === null ? EMPTY_PROJECT_ATOM : environmentProjects.projectAtom(ref));
}

export function useThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
  );
}

/** The shell without its streaming timestamps; see quietThreadShellAtom. */
export function useQuietThreadShell(ref: ScopedThreadRef | null): EnvironmentThreadShell | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
  );
}

/** One field of the quiet shell; re-renders only when the selected value changes. */
export function useQuietThreadShellSelector<A>(
  ref: ScopedThreadRef | null,
  select: (shell: EnvironmentThreadShell | null) => A,
): A {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    select,
  );
}

const selectShellModelInstanceId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.modelSelection.instanceId;
const selectShellModel = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.modelSelection.model;

/** A thread's model. The shell can leave the thread out; its family read still carries the row. */
export function useThreadModelSelection(
  ref: ScopedThreadRef | null,
): Pick<ModelSelection, "instanceId" | "model"> | null {
  const instanceId = useQuietThreadShellSelector(ref, selectShellModelInstanceId);
  const model = useQuietThreadShellSelector(ref, selectShellModel);
  const family = useEnvironmentQuery(
    ref !== null && instanceId === null
      ? threadFamilies.familyAtom(ref.environmentId, ref.threadId)
      : null,
  );
  if (instanceId !== null && model !== null) return { instanceId, model };
  return family.data?.threads.find((row) => row.id === ref?.threadId)?.modelSelection ?? null;
}

/** The thread's `{ projectId, worktreePath }`, holding through non-workspace shell changes. */
export function useThreadWorkspace(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_WORKSPACE_ATOM : environmentThreadShells.threadWorkspaceAtom(ref),
  );
}

const EMPTY_THREAD_ISSUES: ReadonlyArray<ThreadIssueLink> = Object.freeze([]);

// Shell rebuilds can hand back an equal `issues` in a new array, so compare structurally.
const threadIssueLinksAtom = Atom.family((key: string) =>
  Atom.make(
    (get) =>
      get(environmentThreadShells.quietThreadShellAtom(parseThreadKey(key)))?.issues ??
      EMPTY_THREAD_ISSUES,
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`web-thread-issue-links:${key}`)),
);

/** The thread's linked issues, holding through shell changes that leave them alone. */
export function useThreadIssueLinks(ref: ScopedThreadRef): ReadonlyArray<ThreadIssueLink> {
  return useAtomValue(threadIssueLinksAtom(threadKey(ref)));
}

/** Every thread shell, held through streaming ticks and recorded opens unless `live` is set. */
export function useQuietThreadShells(live = false): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(
    live
      ? environmentThreadShells.visibleThreadShellsAtom
      : environmentThreadShells.quietThreadShellsAtom,
  );
}

export function useChildThreadInputs(ref: ScopedThreadRef | null) {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_SHELLS_ATOM : environmentThreadShells.childThreadInputsAtom(ref),
  );
}

export function useThreadProjection(ref: ScopedThreadRef | null): EnvironmentThread | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.threadAtom(ref),
  );
}

/** The thread's structure, held through streamed assistant and reasoning text; see ThreadStructure. */
export function useQuietThreadProjection(
  ref: ScopedThreadRef | null,
): EnvironmentThreadStructure | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.quietThreadAtom(ref),
  );
}

/** The structure without rows and nodes, held through tool starts and finishes; see ThreadOutline. */
export function useThreadOutline(ref: ScopedThreadRef | null): EnvironmentThreadOutline | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.threadOutlineAtom(ref),
  );
}

const nullSelections = new WeakMap<object, Atom.Atom<unknown>>();

function nullSelectionAtom<S, A>(select: (value: S) => A, empty: S): Atom.Atom<A> {
  let atom = nullSelections.get(select);
  if (atom === undefined) {
    atom = Atom.make(() => select(empty));
    nullSelections.set(select, atom);
  }
  return atom as Atom.Atom<A>;
}

/**
 * One value read from the thread's structure, held while it stays equal: a tool start or finish
 * that leaves it alone does not render the caller. `select` must keep its identity between renders.
 */
export function useThreadStructureValue<A>(
  ref: ScopedThreadRef | null,
  select: (structure: ThreadStructure | null) => A,
): A {
  return useAtomValue(
    ref === null
      ? nullSelectionAtom(select, null)
      : environmentThreadDetails.structureValueAtom(ref, select),
  );
}

/** As `useThreadStructureValue`, over the rows `useQuietThreadVisibleTurnItems` returns. */
export function useQuietThreadVisibleTurnItemsValue<A>(
  ref: ScopedThreadRef | null,
  select: (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) => A,
): A {
  return useAtomValue(
    ref === null
      ? nullSelectionAtom(select, EMPTY_VISIBLE_TURN_ITEMS)
      : environmentThreadDetails.quietVisibleTurnItemsValueAtom(ref, select),
  );
}

const EMPTY_THREAD_NODES: ThreadStructure["nodes"] = Object.freeze([]);
const selectThreadNodes = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.nodes ?? EMPTY_THREAD_NODES;

/** The thread's execution nodes, which the outline leaves out: every tool call replaces them. */
export function useThreadNodes(ref: ScopedThreadRef | null): ThreadStructure["nodes"] {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_PROJECTION_ATOM : environmentThreadDetails.quietThreadAtom(ref),
    selectThreadNodes,
  );
}

/** The detail's live visit mark, which the thread structure leaves out. */
export function useThreadLastVisitedAt(ref: ScopedThreadRef | null): DateTime.Utc | null {
  return useAtomValue(
    ref === null ? EMPTY_LAST_VISITED_AT_ATOM : environmentThreadDetails.lastVisitedAtAtom(ref),
  );
}

/** The detail's live `updatedAt`, which the thread structure leaves out. */
export function useThreadUpdatedAt(ref: ScopedThreadRef | null): DateTime.Utc | null {
  return useAtomValue(
    ref === null ? EMPTY_UPDATED_AT_ATOM : environmentThreadDetails.updatedAtAtom(ref),
  );
}

export function useThreadStatus(ref: ScopedThreadRef | null): EnvironmentThreadStatus {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_STATUS_ATOM : environmentThreadDetails.statusAtom(ref),
  );
}

export function useThreadError(ref: ScopedThreadRef | null): ThreadSyncError | null {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_ERROR_ATOM : environmentThreadDetails.errorAtom(ref),
  );
}

export function useThreadHistory(ref: ScopedThreadRef | null): ThreadHistoryMeta {
  return useAtomValue(
    ref === null ? EMPTY_THREAD_HISTORY_ATOM : environmentThreadDetails.historyAtom(ref),
  );
}

export function resolveThreadDetailRef(
  ref: ScopedThreadRef | null,
  options: {
    shellExists: boolean;
    waitForShell: boolean;
  },
): ScopedThreadRef | null {
  return ref !== null && (!options.waitForShell || options.shellExists) ? ref : null;
}

export function useThreadVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.visibleTurnItemsAtom(ref),
  );
}

/** Visible turn items held through streamed assistant text; see useAssistantMessageText. */
export function useTimelineVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.timelineVisibleTurnItemsAtom(ref),
  );
}

/** One assistant message's live text, or null when the thread does not hold the item. */
export function useAssistantMessageText(
  ref: ScopedThreadRef | null,
  itemId: string | undefined,
): string | null {
  return useAtomValue(
    ref === null || itemId === undefined
      ? EMPTY_ASSISTANT_MESSAGE_TEXT_ATOM
      : environmentThreadDetails.assistantMessageTextAtom(ref, itemId),
  );
}

/** Visible turn items without their streamed text; see ThreadStructure. */
export function useQuietThreadVisibleTurnItems(
  ref: ScopedThreadRef | null,
): ReadonlyArray<ThreadStructureVisibleTurnItem> {
  return useAtomValue(
    ref === null
      ? EMPTY_VISIBLE_TURN_ITEMS_ATOM
      : environmentThreadDetails.quietVisibleTurnItemsAtom(ref),
  );
}

export function useThreadCheckpointSummaries(
  ref: ScopedThreadRef | null,
): ReadonlyArray<ThreadCheckpointSummary> {
  return useAtomValue(
    ref === null
      ? EMPTY_CHECKPOINT_SUMMARIES_ATOM
      : environmentThreadDetails.checkpointSummariesAtom(ref),
  );
}

export function readProject(ref: ScopedProjectRef): EnvironmentProject | null {
  return appAtomRegistry.get(environmentProjects.projectAtom(ref));
}

export function subscribeProject(
  ref: ScopedProjectRef,
  listener: (project: EnvironmentProject | null) => void,
): () => void {
  return appAtomRegistry.subscribe(environmentProjects.projectAtom(ref), listener);
}

export function readProjects(): ReadonlyArray<EnvironmentProject> {
  return appAtomRegistry.get(environmentProjects.projectsAtom);
}

export function subscribeProjects(
  listener: (projects: ReadonlyArray<EnvironmentProject>) => void,
): () => void {
  return appAtomRegistry.subscribe(environmentProjects.projectsAtom, listener);
}

export function waitForProject(
  ref: ScopedProjectRef,
  timeoutMs = 10_000,
): Promise<EnvironmentProject> {
  const current = readProject(ref);
  if (current !== null) return Promise.resolve(current);

  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => {
      unsubscribe?.();
      reject(translatableError(msg("The project did not appear in the desktop app.")));
    }, timeoutMs);
    const finish = (project: EnvironmentProject | null) => {
      if (project === null) return;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(project);
    };
    unsubscribe = appAtomRegistry.subscribe(environmentProjects.projectAtom(ref), finish);
    finish(readProject(ref));
  });
}

/** Waits for removal from the live store; delete replies arrive before the shell stream. */
export function waitForProjectRemoval(ref: ScopedProjectRef, timeoutMs = 5_000): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentProjects.projectAtom(ref),
    predicate: (project) => project === null,
    timeoutMs,
  });
}

/** The thread's loaded timeline, for a handler that reads it once instead of subscribing. */
export function readThreadTurnItems(ref: ScopedThreadRef) {
  return (
    appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection
      .visibleTurnItems ?? []
  );
}

/** An environment's thread shells with `threadId`'s family, which the shell can leave out. */
export function readEnvironmentThreadsWithFamily(environmentId: EnvironmentId, threadId: ThreadId) {
  return threadFamilies.readWithFamily(appAtomRegistry, environmentId, threadId, () =>
    appAtomRegistry.get(environmentThreadShells.environmentThreadsAtom(environmentId)),
  );
}

export function readThreadCheckpointSummaries(ref: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadDetails.checkpointSummariesAtom(ref));
}

export function readThreadShell(ref: ScopedThreadRef): EnvironmentThreadShell | null {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
}

export function waitForThreadShell(ref: ScopedThreadRef, timeoutMs = 5_000): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentThreadShells.threadShellAtom(ref),
    predicate: (thread) => thread !== null,
    timeoutMs,
  });
}

/** Waits for removal from the live store; delete replies arrive before the shell stream. */
export function waitForThreadShellRemoval(
  ref: ScopedThreadRef,
  timeoutMs = 5_000,
): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentThreadShells.threadShellAtom(ref),
    predicate: (thread) => thread === null,
    timeoutMs,
  });
}

const FALSE_BOOLEAN_ATOM = Atom.make(false).pipe(Atom.withLabel("web-boolean:false"));

const environmentSupportsServerBrowserAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .serverBrowser === true,
  ).pipe(Atom.withLabel(`web-env-supports-server-browser:${environmentId}`)),
);

export function useEnvironmentSupportsServerBrowser(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? FALSE_BOOLEAN_ATOM
      : environmentSupportsServerBrowserAtomFamily(environmentId),
  );
}

export function readEnvironmentSupportsServerBrowser(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .serverBrowser === true
  );
}

export function readEnvironmentServerConfigLoaded(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(environmentServerConfigsAtom).has(environmentId);
}

export function readEnvironmentSupportsAutoSettleOptOut(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadAutoSettleOptOut === true
  );
}

const environmentSupportsReviewFileGroupsAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .reviewFileGroups === true,
  ).pipe(Atom.withLabel(`web-env-supports-review-file-groups:${environmentId}`)),
);

export function useEnvironmentSupportsReviewFileGroups(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? FALSE_BOOLEAN_ATOM
      : environmentSupportsReviewFileGroupsAtomFamily(environmentId),
  );
}

/** Whether the environment's Labs → Thread groups setting is on. */
export function readEnvironmentThreadGroupsEnabled(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings
      .threadGroupsEnabled === true
  );
}

export function readEnvironmentThreadRefs(
  environmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  return appAtomRegistry.get(environmentThreadShells.environmentThreadRefsAtom(environmentId));
}

export function readThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
}

export function readVisibleThreadShells(): ReadonlyArray<EnvironmentThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.visibleThreadShellsAtom);
}

export function readDelegatedUnderParent(): ReadonlySet<string> {
  return appAtomRegistry.get(environmentThreadShells.delegatedUnderParentAtom);
}

function shellParentThreadId(
  thread: Pick<OrchestrationV2ThreadShell, "forkedFrom" | "lineage">,
): ThreadId | null {
  return thread.forkedFrom?.type === "run"
    ? thread.forkedFrom.threadId
    : thread.lineage.parentThreadId;
}

/** Retains unchanged reachable shells so unrelated streams do not re-render the panel. */
export function selectThreadRelationshipShells(
  threadId: ThreadId,
  projection: Pick<ThreadStructure, "thread" | "subagents" | "contextTransfers"> | null,
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const named = new Set<string>([threadId]);
  if (projection !== null) {
    const parentThreadId = shellParentThreadId(projection.thread);
    if (parentThreadId !== null) named.add(parentThreadId);
    for (const subagent of projection.subagents) {
      if (subagent.childThreadId !== null) named.add(subagent.childThreadId);
      for (const agent of subagent.workflow?.agents ?? []) {
        if (agent.childThreadId !== undefined) named.add(agent.childThreadId);
      }
    }
    for (const transfer of projection.contextTransfers) {
      named.add(transfer.sourceThreadId);
      named.add(transfer.targetThreadId);
    }
  }
  const current = threads.find((thread) => thread.id === threadId);
  const currentParentId = current === undefined ? null : shellParentThreadId(current);
  if (currentParentId !== null) named.add(currentParentId);
  return threads.filter(
    (thread) => named.has(thread.id) || shellParentThreadId(thread) === threadId,
  );
}

const relationshipShellsAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: ReadonlyArray<OrchestrationV2ThreadShell> = [];
  return Atom.make((get) => {
    const next = selectThreadRelationshipShells(
      ref.threadId,
      get(environmentThreadDetails.threadOutlineAtom(ref))?.projection ?? null,
      get(environmentThreadShells.environmentThreadsAtom(ref.environmentId)),
    ).map(
      (thread) =>
        get(
          environmentThreadShells.quietThreadShellAtom({
            environmentId: ref.environmentId,
            threadId: thread.id,
          }),
        )?.source ?? thread,
    );
    if (arrayElementsEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-thread-relationship-shells:${key}`));
});

export function useThreadRelationshipShells(
  ref: ScopedThreadRef,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return useAtomValue(relationshipShellsAtomFamily(threadKey(ref)));
}

const EMPTY_SUBAGENT_SHELLS: ReadonlyArray<OrchestrationV2ThreadShell> = [];
const EMPTY_SUBAGENT_SHELLS_ATOM = Atom.make(EMPTY_SUBAGENT_SHELLS);

export function useDescendantSubagentShells(
  ref: ScopedThreadRef | null,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  return useAtomValue(
    ref === null
      ? EMPTY_SUBAGENT_SHELLS_ATOM
      : environmentThreadShells.descendantSubagentsAtom(ref),
  );
}

const NO_SUBAGENTS_ATOM = Atom.make(false);
const NO_FAMILY_MOUNT_ATOM = Atom.make(null);

const threadNeedsFamilyAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) =>
    hasSettledDelegatedChild(get(environmentThreadDetails.threadOutlineAtom(ref))?.projection),
  ).pipe(Atom.withLabel(`web-thread-subagents-needs-family:${key}`));
});

const threadSubagentFamilySettledAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make(
    (get) =>
      get(threadNeedsFamilyAtomFamily(key)) &&
      threadFamilyRead(get(threadFamilies.familyAtom(ref.environmentId, ref.threadId))) ===
        "settled",
  ).pipe(Atom.withLabel(`web-thread-subagents-family-settled:${key}`));
});

/**
 * Whether `ref`'s descendant shells are backed by a settled family read, so a settled delegated
 * child missing from them was archived or deleted. Mounts the family only while such a child exists.
 */
export function useSubagentChildShellsComplete(ref: ScopedThreadRef | null): boolean {
  const key = ref === null ? null : threadKey(ref);
  const needsFamily = useAtomValue(
    key === null ? NO_SUBAGENTS_ATOM : threadNeedsFamilyAtomFamily(key),
  );
  useAtomMount(
    ref === null || !needsFamily
      ? NO_FAMILY_MOUNT_ATOM
      : threadFamilies.mountAtom(ref.environmentId, ref.threadId, "subagents"),
  );
  return useAtomValue(
    key === null ? NO_SUBAGENTS_ATOM : threadSubagentFamilySettledAtomFamily(key),
  );
}

const threadHasSubagentsAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  return Atom.make((get) =>
    hasAnyThreadSubagents({
      currentThreadId: ref.threadId,
      projection: get(environmentThreadDetails.threadOutlineAtom(ref))?.projection ?? null,
      shells: get(environmentThreadShells.descendantSubagentsAtom(ref)),
      childShellsComplete: get(threadSubagentFamilySettledAtomFamily(key)),
    }),
  ).pipe(Atom.withLabel(`web-thread-has-subagents:${key}`));
});

/** Whether the thread's projection or child shells show a subagent; holds while that answer does. */
export function useThreadHasSubagents(ref: ScopedThreadRef | null): boolean {
  useSubagentChildShellsComplete(ref);
  return useAtomValue(
    ref === null ? NO_SUBAGENTS_ATOM : threadHasSubagentsAtomFamily(threadKey(ref)),
  );
}

const EMPTY_NODE_ID_SET: ReadonlySet<NodeId> = new Set();
const EMPTY_NODE_ID_SET_ATOM = Atom.make(EMPTY_NODE_ID_SET);

const reopenedRemoteTasksAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: ReadonlySet<NodeId> = EMPTY_NODE_ID_SET;
  return Atom.make((get) => {
    const reopened = new Set<NodeId>();
    const seen = new Set<string>();
    const tasks = get(environmentThreadDetails.threadOutlineAtom(ref))?.projection.subagents ?? [];
    // Follow-ups share a child thread, so only its newest task shows the live work.
    for (const task of tasks.toReversed()) {
      const child = task.remoteChild;
      if (child === undefined || seen.has(threadKey(child))) continue;
      seen.add(threadKey(child));
      const shell = get(environmentThreadShells.quietThreadShellAtom(child));
      if (
        task.completedAt !== null &&
        shell?.connectionPhase === "connected" &&
        delegatedChildIsWorking(shell.source)
      ) {
        reopened.add(task.id);
      }
    }
    const next = reopened.size === 0 ? EMPTY_NODE_ID_SET : reopened;
    if (previous.size === next.size) {
      let same = true;
      for (const id of next) {
        if (!previous.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-reopened-remote-tasks:${key}`));
});

/** Remote tasks that finished but whose thread on a connected environment is at work again. */
export function useReopenedRemoteTasks(ref: ScopedThreadRef | null): ReadonlySet<NodeId> {
  return useAtomValue(
    ref === null ? EMPTY_NODE_ID_SET_ATOM : reopenedRemoteTasksAtomFamily(threadKey(ref)),
  );
}

interface SubagentChild {
  readonly threadId: ThreadId;
  /** Set when the task ran on a linked environment, which holds its thread. */
  readonly environmentId?: EnvironmentId;
  readonly title: string | null | undefined;
}

/**
 * The subagents a response reported on, read once on demand so a timeline row does not subscribe
 * to the thread for it. A result reaches the thread as a message from the subagent's thread or as
 * a completion notice, at the start of a run or steered into one, so the inputs just before the
 * response decide it. Turn items are read because older history loads nothing else.
 */
export function readResponseSubagents(
  ref: ScopedThreadRef,
  itemId: TurnItemId,
): ReadonlyArray<Omit<SubagentChild, "title"> & { readonly title: string }> {
  const projection = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
  if (!projection) return [];
  const items = projection.visibleTurnItems;
  const isInput = (index: number) => {
    const type = items[index]?.item.type;
    return type === "user_message" || type === "notification";
  };
  let index = items.findIndex((projected) => projected.sourceItemId === itemId) - 1;
  while (index >= 0 && !isInput(index)) index -= 1;

  const byTask = new Map<NodeId, SubagentChild>();
  const local = new Map<ThreadId, SubagentChild>();
  const remember = (
    taskId: NodeId,
    childThreadId: ThreadId | null,
    remote: OrchestrationV2RemoteTaskChild | undefined,
    title: string | null,
  ) => {
    if (childThreadId !== null) {
      const child = { threadId: childThreadId, title };
      byTask.set(taskId, child);
      local.set(childThreadId, child);
    } else if (remote) {
      // A task sent to a linked environment has no thread here; its thread lives there.
      const { threadId, environmentId } = remote;
      byTask.set(taskId, { threadId, environmentId, title: title ?? remote.title });
    }
  };
  for (const { item } of items) {
    if (item.type === "subagent") {
      remember(item.subagentId, item.childThreadId, item.remoteChild, null);
    }
  }
  for (const subagent of projection.subagents) {
    remember(subagent.id, subagent.childThreadId, subagent.remoteChild, subagent.title);
  }

  const found = new Map<string, SubagentChild>();
  const add = (child: SubagentChild | undefined) => {
    if (child) found.set(`${child.environmentId ?? ""}:${child.threadId}`, child);
  };
  for (; index >= 0 && isInput(index); index -= 1) {
    const item = items[index]!.item;
    if (item.type === "notification") {
      // A notice names its child itself, so it counts even when the task is no longer loaded.
      if ("childThreadId" in item.source && item.source.childThreadId !== undefined) {
        const threadId = item.source.childThreadId;
        add(local.get(threadId) ?? { threadId, title: null });
      }
      for (const taskId of "taskIds" in item.source ? item.source.taskIds : []) {
        add(byTask.get(taskId));
      }
    } else if (item.type === "user_message") {
      const message = projection.messages.find(({ id }) => id === item.messageId);
      for (const taskId of message?.delegatedCompletion?.taskIds ?? []) add(byTask.get(taskId));
      // A sender counts only as this thread's subagent: a child's first message comes from its parent.
      if (item.senderThreadId !== undefined) add(local.get(item.senderThreadId));
    }
  }
  return [...found.values()].map(({ title, ...child }) => ({
    ...child,
    title:
      title?.trim() ||
      appAtomRegistry
        .get(
          environmentThreadShells.quietThreadShellAtom({
            environmentId: child.environmentId ?? ref.environmentId,
            threadId: child.threadId,
          }),
        )
        ?.title.trim() ||
      // oxlint-disable-next-line t3code/no-untranslated-copy -- subagent title stored in the reply record sent to the agent
      "Agent",
  }));
}
