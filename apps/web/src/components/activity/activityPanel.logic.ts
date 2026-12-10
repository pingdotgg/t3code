import type { ThreadCheckpointSummary } from "@t3tools/client-runtime/state/thread-checkpoints";
import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/models";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { deriveLatestThreadRun } from "@t3tools/client-runtime/state/thread-execution";
import {
  repositoryFilePath,
  turnChanges,
  turnHasChanges,
} from "@t3tools/client-runtime/state/thread-repositories";
import type {
  ModelSelection,
  OrchestrationV2ProjectedTurnItem,
  ProviderInstanceId,
  RunId,
  ServerProvider,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";

import type { MessageResolver } from "../../i18n/messages";
import {
  deriveTimelineEntriesFromVisibleTurnItems,
  workLogEntryIsToolLike,
  type WorkLogEntry,
} from "../../session-logic";
import { getDisplayModelName } from "../chat/providerIconUtils";

export const ACTIVITY_TOOL_CALL_LIMIT = 40;
export const ACTIVITY_CHANGED_FILE_LIMIT = 50;

export interface ActivityServing {
  readonly model: string;
  readonly account: string | null;
  readonly provider: ServerProvider | null;
}

/** The model and provider account serving the thread now; the runtime wins over the selection. */
export function resolveActivityServing(input: {
  readonly modelSelection: ModelSelection;
  readonly runtimeInstanceId: ProviderInstanceId | null | undefined;
  readonly reportedSelection: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ActivityServing {
  const instanceId = input.runtimeInstanceId ?? input.modelSelection.instanceId;
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId) ?? null;
  const selection =
    input.reportedSelection?.instanceId === instanceId
      ? input.reportedSelection
      : input.modelSelection;
  const slug = provider
    ? (resolveSelectableModel(provider.driver, selection.model, provider.models) ?? selection.model)
    : selection.model;
  const model = provider?.models.find((candidate) => candidate.slug === slug);
  return {
    model: model ? getDisplayModelName(model) : formatModelSlugName(slug),
    account: provider ? resolveProviderInstanceDisplayName(provider) : null,
    provider,
  };
}

function isToolRowCandidate(
  row: ThreadStructureVisibleTurnItem,
  runId: RunId,
): row is OrchestrationV2ProjectedTurnItem {
  return (
    row.item.runId === runId &&
    row.item.type !== "assistant_message" &&
    row.item.type !== "reasoning"
  );
}

export interface ActivityToolCalls {
  readonly entries: ReadonlyArray<WorkLogEntry>;
  /** Earlier tool calls of the run left out to keep the list short. */
  readonly hiddenCount: number;
}

const NO_TOOL_CALLS: ActivityToolCalls = { entries: [], hiddenCount: 0 };

/** The latest run's tool calls, as the timeline's work log presents them, newest last. */
export function deriveActivityToolCalls(
  projection: ThreadStructure,
  resolve: MessageResolver,
): ActivityToolCalls {
  const runId = deriveLatestThreadRun(projection)?.runId;
  if (runId === undefined) return NO_TOOL_CALLS;
  const rows = projection.visibleTurnItems.filter((row) => isToolRowCandidate(row, runId));
  if (rows.length === 0) return NO_TOOL_CALLS;
  const entries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: rows,
    optimisticMessages: [],
    attempts: projection.attempts,
    nodes: projection.nodes,
    plans: projection.plans,
    resolve,
  }).flatMap((entry) =>
    entry.kind === "work" && workLogEntryIsToolLike(entry.entry) ? [entry.entry] : [],
  );
  const hiddenCount = Math.max(0, entries.length - ACTIVITY_TOOL_CALL_LIMIT);
  return { entries: hiddenCount === 0 ? entries : entries.slice(hiddenCount), hiddenCount };
}

export interface ActivityChangedFile {
  readonly key: string;
  /** Shown path, from the thread's folder where the repository's place in it is known. */
  readonly displayPath: string;
  /** The diff selection's file path; null opens the file's repository section instead. */
  readonly filePath: string | null;
  readonly repositoryPath: string | null;
  readonly additions: number;
  readonly deletions: number;
}

export interface ActivityChangedTurn {
  readonly runId: RunId;
  readonly files: ReadonlyArray<ActivityChangedFile>;
  readonly totals: {
    readonly count: number;
    readonly additions: number;
    readonly deletions: number;
  };
  /** Changed files the summary counts but this list does not show. */
  readonly hiddenCount: number;
}

/** The newest turn that changed files, flattened across the thread folder and its repositories. */
export function deriveLatestChangedTurn(
  summaries: ReadonlyArray<ThreadCheckpointSummary>,
): ActivityChangedTurn | null {
  let latest: ThreadCheckpointSummary | null = null;
  for (const summary of summaries) {
    if (!turnHasChanges(summary)) continue;
    if (latest === null || summary.checkpointTurnCount >= latest.checkpointTurnCount) {
      latest = summary;
    }
  }
  if (latest === null) return null;
  const changes = turnChanges(latest);
  const files: ActivityChangedFile[] = changes.rootFiles.map((file) => ({
    key: `.:${file.path}`,
    displayPath: file.path,
    filePath: file.path,
    repositoryPath: null,
    additions: file.additions,
    deletions: file.deletions,
  }));
  for (const repository of changes.repositories) {
    for (const file of repository.files) {
      const threadPath =
        repository.relativePath === undefined
          ? null
          : repositoryFilePath(repository.relativePath, file.path);
      files.push({
        key: `${repository.repositoryPath}:${file.path}`,
        displayPath: threadPath ?? `${repository.name}/${file.path}`,
        filePath: threadPath,
        repositoryPath: repository.repositoryPath,
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  }
  const shown = files.slice(0, ACTIVITY_CHANGED_FILE_LIMIT);
  return {
    runId: latest.runId,
    files: shown,
    totals: changes.totals,
    hiddenCount: Math.max(0, changes.totals.count - shown.length),
  };
}
