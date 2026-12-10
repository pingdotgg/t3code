import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import {
  EnvironmentAuthorizationError,
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2GetThreadTraceInput,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TraceThread,
  type ThreadId,
  type OrchestrationGetTurnDiffResult,
  type OrchestrationV2GetTurnItemInput,
} from "@t3tools/contracts";
import {
  TRACE_DEFAULT_MAX_DEPTH,
  TRACE_MAX_DEPTH,
  TRACE_MAX_ITEMS_PER_THREAD,
  TRACE_MAX_THREADS,
  TRACE_MAX_TOTAL_ITEMS,
  allocateThreadItemBudgets,
  isTraceBookkeepingItem,
  projectThreadRecordsToTraceThread,
} from "@t3tools/shared/threadTraceProjection";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { HttpClient } from "effect/http";
import { Atom } from "effect/reactivity";

import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
  type CommandOutputView,
} from "./commandOutput.ts";

import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentCommand,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ManagedRelayDpopSigner from "../relay/managedRelay.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";

interface FallbackTraceQueueEntry {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly parentSubagentId: NodeId | null;
  readonly depth: number;
}

function mergeProjectionSubagents(
  base: OrchestrationV2ThreadProjection["subagents"],
  extra: OrchestrationV2ThreadProjection["subagents"],
): OrchestrationV2ThreadProjection["subagents"] {
  if (extra.length === 0) return base;
  const byId = new Map(base.map((sub) => [sub.id, sub] as const));
  for (const sub of extra) {
    if (!byId.has(sub.id)) byId.set(sub.id, sub);
  }
  return [...byId.values()];
}

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);

/**
 * Fallback trace builder for servers that do not yet implement `orchestration.getThreadTrace`.
 * Reads root + child subagent projections using standard `getThreadProjection` / `getThreadFamily`
 * RPCs and projects them locally into the exact same metadata-only `OrchestrationV2ThreadTrace`.
 */
const fetchThreadTraceViaProjections = Effect.fn("orchestration.threadTrace.fallback")(function* (
  input: OrchestrationV2GetThreadTraceInput,
) {
  const maxDepth = Math.min(
    TRACE_MAX_DEPTH,
    Math.max(0, input.maxDepth ?? TRACE_DEFAULT_MAX_DEPTH),
  );
  const generatedAt = yield* DateTime.now;

  // Best-effort family lookup to include lineage-linked subagent threads.
  const familyChildrenByParent = new Map<ThreadId, ThreadId[]>();
  const familyResult = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
    threadId: input.threadId,
    compactShell: true,
    compactIds: true,
  }).pipe(Effect.orElseSucceed(() => null));
  if (familyResult !== null) {
    for (const shell of familyResult.threads) {
      if (
        shell.lineage.relationshipToParent !== "subagent" ||
        shell.lineage.sideChat === true ||
        shell.lineage.parentThreadId === null ||
        shell.lineage.parentThreadId === shell.id
      ) {
        continue;
      }
      const list = familyChildrenByParent.get(shell.lineage.parentThreadId);
      if (list) list.push(shell.id);
      else familyChildrenByParent.set(shell.lineage.parentThreadId, [shell.id]);
    }
  }

  const visited = new Set<ThreadId>([input.threadId]);
  let currentLevel: FallbackTraceQueueEntry[] = [
    {
      threadId: input.threadId,
      parentThreadId: null,
      parentSubagentId: null,
      depth: 0,
    },
  ];
  const loaded: Array<{
    readonly entry: FallbackTraceQueueEntry;
    readonly projection: OrchestrationV2ThreadProjection;
    readonly eligibleItemCount: number;
  }> = [];
  let truncated = false;

  while (currentLevel.length > 0) {
    const fetchedLevel = yield* Effect.forEach(
      currentLevel,
      (entry) => {
        const isRoot = entry.depth === 0;
        const loadProjection = request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
          threadId: entry.threadId,
          omitCheckpointFiles: true,
        });
        if (!isRoot) {
          return loadProjection.pipe(
            Effect.map((projection) => ({ entry, projection })),
            Effect.orElseSucceed(() => null),
          );
        }
        return Effect.all(
          {
            projection: loadProjection,
            allSubagents: request(ORCHESTRATION_V2_WS_METHODS.getThreadProjection, {
              threadId: entry.threadId,
              fields: ["subagents"],
            }).pipe(Effect.orElseSucceed(() => null)),
          },
          { concurrency: 2 },
        ).pipe(
          Effect.map(({ projection, allSubagents }) => ({
            entry,
            projection:
              allSubagents === null
                ? projection
                : {
                    ...projection,
                    subagents: mergeProjectionSubagents(
                      projection.subagents,
                      allSubagents.subagents,
                    ),
                  },
          })),
        );
      },
      { concurrency: 6 },
    );

    const nextLevel: FallbackTraceQueueEntry[] = [];
    for (const item of fetchedLevel) {
      if (item === null) continue;
      const { entry, projection } = item;
      const rolledBackRunIds = new Set(
        projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
      );
      const eligibleItemCount = projection.turnItems.filter(
        (turnItem) =>
          !isTraceBookkeepingItem(turnItem) &&
          (turnItem.runId === null || !rolledBackRunIds.has(turnItem.runId)),
      ).length;
      loaded.push({ entry, projection, eligibleItemCount });

      const rolledBackChildThreadIds = new Set<ThreadId>();
      const keptChildThreadIds = new Set<ThreadId>();
      const childTargets: Array<{
        readonly threadId: ThreadId;
        readonly subagentId: NodeId | null;
      }> = [];

      for (const subagent of projection.subagents) {
        const isRolledBack = subagent.runId !== null && rolledBackRunIds.has(subagent.runId);
        if (subagent.childThreadId !== null) {
          if (isRolledBack) rolledBackChildThreadIds.add(subagent.childThreadId);
          else {
            keptChildThreadIds.add(subagent.childThreadId);
            childTargets.push({ threadId: subagent.childThreadId, subagentId: subagent.id });
          }
        }
        for (const wfAgent of subagent.workflow?.agents ?? []) {
          if (wfAgent.childThreadId !== undefined) {
            if (isRolledBack) rolledBackChildThreadIds.add(wfAgent.childThreadId);
            else {
              keptChildThreadIds.add(wfAgent.childThreadId);
              childTargets.push({ threadId: wfAgent.childThreadId, subagentId: subagent.id });
            }
          }
        }
      }
      for (const turnItem of projection.turnItems) {
        if (turnItem.type !== "subagent" || turnItem.childThreadId === null) continue;
        if (turnItem.runId !== null && rolledBackRunIds.has(turnItem.runId)) {
          rolledBackChildThreadIds.add(turnItem.childThreadId);
          continue;
        }
        keptChildThreadIds.add(turnItem.childThreadId);
        childTargets.push({ threadId: turnItem.childThreadId, subagentId: turnItem.subagentId });
      }
      for (const familyChildId of familyChildrenByParent.get(entry.threadId) ?? []) {
        if (keptChildThreadIds.has(familyChildId) || rolledBackChildThreadIds.has(familyChildId)) {
          continue;
        }
        childTargets.push({ threadId: familyChildId, subagentId: null });
      }

      for (const target of childTargets) {
        if (visited.has(target.threadId)) continue;
        if (entry.depth >= maxDepth || visited.size >= TRACE_MAX_THREADS) {
          truncated = true;
          continue;
        }
        visited.add(target.threadId);
        nextLevel.push({
          threadId: target.threadId,
          parentThreadId: entry.threadId,
          parentSubagentId: target.subagentId,
          depth: entry.depth + 1,
        });
      }
    }
    currentLevel = nextLevel;
  }

  const budgets = allocateThreadItemBudgets(
    loaded.map((entry) => entry.eligibleItemCount),
    TRACE_MAX_TOTAL_ITEMS,
    TRACE_MAX_ITEMS_PER_THREAD,
  );
  const traceThreads: OrchestrationV2TraceThread[] = loaded.map(({ entry, projection }, index) => {
    const projected = projectThreadRecordsToTraceThread({
      thread: projection.thread,
      parentThreadId: entry.parentThreadId,
      parentSubagentId: entry.parentSubagentId,
      depth: entry.depth,
      runs: projection.runs,
      nodes: projection.nodes,
      subagents: projection.subagents,
      providerThreads: projection.providerThreads,
      providerTurns: projection.providerTurns,
      runtimeRequests: projection.runtimeRequests,
      turnItems: projection.turnItems,
      itemBudget: budgets[index] ?? 0,
    });
    if (projected.itemsTruncated) truncated = true;
    return projected;
  });

  return {
    rootThreadId: input.threadId,
    generatedAt,
    maxDepth,
    threads: traceThreads,
    truncated,
  };
});

export function createOrchestrationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options: {
    /** Re-checks `threadTitles` when one of their threads leaves the shell, and the archive on any removal. */
    readonly shellState?: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentShellState, "removedAt">>;
    /** Runs on each turn-range and full-thread diff the server answers. */
    readonly onCheckpointDiffAnswer?: QueryAnswerHandler<
      { readonly ignoreWhitespace?: boolean },
      OrchestrationGetTurnDiffResult
    >;
  } = {},
) {
  const onCheckpointDiffAnswer =
    options.onCheckpointDiffAnswer === undefined
      ? {}
      : { onAnswer: options.onCheckpointDiffAnswer };
  const shellState = options.shellState;
  const liveTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: 60_000,
    idleTtlMs: 60_000,
  });
  // A settled item's revision is its updatedAt, so the answer for it never goes stale.
  const settledTurnItem = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:turn-item",
    tag: ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 5 * 60_000,
  });
  const refreshThreadLookup = ({
    environmentId,
    input,
  }: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadIds: ReadonlyArray<ThreadId> };
  }) => {
    if (shellState === undefined) return undefined;
    const state = shellState(environmentId);
    return Atom.make((get) => {
      const { removedAt } = get(state);
      return Math.max(-1, ...input.threadIds.map((threadId) => removedAt.get(threadId) ?? -1));
    });
  };
  return {
    threadTitles: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-titles",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
      staleTimeMs: 0,
      idleTtlMs: 0,
      // Deleting a thread the shell already left out keeps these ids, so the query would not rerun.
      // A removal can also be an archive, so it only prompts a re-check.
      refreshTrigger: refreshThreadLookup,
    }),
    threadLinkMetadata: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-link-metadata",
      staleTimeMs: 0,
      idleTtlMs: 0,
      refreshTrigger: refreshThreadLookup,
      execute: Effect.fn("orchestration.threadLinkMetadata")(function* (input: {
        readonly threadIds: ReadonlyArray<ThreadId>;
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const session = yield* SubscriptionRef.get(supervisor.session);
        if (Option.isNone(session)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(msg("The environment has no session.")),
          });
        }
        const config = yield* session.value.initialConfig;
        if (config.threadLinkMetadata === true) {
          return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata, input);
        }
        const titles = yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadTitles, input);
        return Object.fromEntries(
          Object.entries(titles).map(([id, title]) => [
            id,
            { title, projectId: null } satisfies OrchestrationV2ThreadLinkMetadata,
          ]),
        );
      }),
    }),
    threadTranscript: createEnvironmentCommand(runtime, {
      label: "environment-data:orchestration:thread-transcript",
      execute: Effect.fn("orchestration.execute")(function* (input: {
        readonly threadId: ThreadId;
      }) {
        const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
        const prepared = yield* SubscriptionRef.get(supervisor.prepared);
        if (Option.isNone(prepared)) {
          return yield* new EnvironmentRpcUnavailableError({
            environmentId: supervisor.target.environmentId,
            ...translatableMessage(msg("The source environment is not connected.")),
          });
        }
        return yield* fetchEnvironmentThreadTranscript({
          prepared: prepared.value,
          threadId: input.threadId,
          signer: yield* Effect.serviceOption(ManagedRelayDpopSigner.ManagedRelayDpopSigner),
          remoteAuthorization: yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          ),
        });
      }),
    }),
    v2: {
      dispatchCommand: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:orchestration-v2:dispatch-command",
        tag: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      }),
      shell: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      }),
      thread: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:thread",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
        idleTtlMs: 0,
      }),
      // One expanded command row's output. A running command's subscription ends
      // as soon as its row closes, so hidden rows receive nothing; a finished
      // command's final output stays cached so reopening it does not refetch.
      commandOutput: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:command-output",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
        idleTtlMs: 0,
        completeWhen: (view: CommandOutputView) => !view.running,
        completedTtlMs: 5 * 60_000,
        // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
        transform: (frames) =>
          frames.pipe(
            Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
            Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
          ),
      }),
      // The open thread's predicted next prompt, while its composer is mounted.
      promptSuggestion: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "environment-data:orchestration-v2:prompt-suggestion",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
        idleTtlMs: 0,
      }),
    },
    turnDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:turn-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
      ...onCheckpointDiffAnswer,
    }),
    workflowScript: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:workflow-script",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
      staleTimeMs: 300_000,
      idleTtlMs: 300_000,
    }),
    // Mounted only while a subagent inspector is open; running children change between opens.
    nativeChildWork: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:native-child-work",
      tag: ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // On-demand metadata-only execution trace for the Trace panel; falls back to client-side
    // projection assembly on older servers that do not yet expose `orchestration.getThreadTrace`.
    threadTrace: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-trace",
      staleTimeMs: 3_000,
      idleTtlMs: 60_000,
      execute: Effect.fn("orchestration.threadTrace")(function* (
        input: OrchestrationV2GetThreadTraceInput,
      ) {
        const direct = yield* Effect.exit(
          request(ORCHESTRATION_V2_WS_METHODS.getThreadTrace, input),
        );
        if (Exit.isSuccess(direct)) return direct.value;
        if (Cause.hasInterruptsOnly(direct.cause)) return yield* Effect.failCause(direct.cause);
        const failure = Option.getOrUndefined(Cause.findErrorOption(direct.cause));
        if (isEnvironmentAuthorizationError(failure) || isEnvironmentRpcUnavailableError(failure)) {
          return yield* Effect.failCause(direct.cause);
        }
        return yield* fetchThreadTraceViaProjections(input);
      }),
    }),
    stopWorkflow: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:stop-workflow",
      tag: ORCHESTRATION_V2_WS_METHODS.stopWorkflow,
    }),
    forceStopThread: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:orchestration:force-stop-thread",
      tag: ORCHESTRATION_V2_WS_METHODS.forceStopThread,
    }),
    turnItem: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: OrchestrationV2GetTurnItemInput;
    }) =>
      target.input.revision === undefined || target.input.revision === "live"
        ? liveTurnItem(target)
        : settledTurnItem(target),
    fullThreadDiff: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:full-thread-diff",
      tag: ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
      ...onCheckpointDiffAnswer,
    }),
    threadFind: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThread,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    threadFindProgressive: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-find-progressive",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
      completeWhen: (result) => result.complete !== false,
      idleTtlMs: 0,
    }),
    threadSearch: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-search",
      tag: ORCHESTRATION_V2_WS_METHODS.searchThreads,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    archivedShellSnapshot: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:archived-shell-snapshot",
      tag: ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      // The shell reports archiving a thread, and deleting or changing an archived one, as a removal,
      // and replaces `removedAt` on each one.
      refreshTrigger: ({ environmentId }) => {
        if (shellState === undefined) return undefined;
        const state = shellState(environmentId);
        return Atom.make((get) => get(state).removedAt);
      },
    }),
    threadFamily: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-family-for-delete",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
      execute: (input) =>
        request(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          compactShell: true,
          compactIds: true,
          ...input,
        }),
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    threadSpend: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:thread-spend",
      tag: ORCHESTRATION_V2_WS_METHODS.getThreadSpend,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
    // Read right before deleting a worktree, so never served from cache.
    worktreeThreadIds: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:orchestration:worktree-thread-ids",
      tag: ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
      staleTimeMs: 0,
      idleTtlMs: 0,
    }),
  };
}
