import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { sortThreads } from "@t3tools/client-runtime/state/thread-sort";
import {
  COMPOSER_CONTEXT_LABEL_MAX_CHARS,
  type EnvironmentId,
  type SlackConversationRef,
  type SlackConversationSummary,
} from "@t3tools/contracts";
import {
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
} from "~/composerDraftStore";
import type { ThreadRouteTarget } from "~/threadRoutes";
import type { SidebarThreadSortOrder } from "@t3tools/contracts/settings";
import { sanitizeComposerContextLabel } from "@t3tools/shared/composerContextReferences";

interface SlackMentionCopy {
  readonly thread: string;
  readonly directMessage: string;
  readonly groupMessage: string;
}

export function slackMentionLabel({
  summary,
  ref,
  copy,
}: {
  readonly summary: SlackConversationSummary;
  readonly ref: SlackConversationRef;
  readonly copy: SlackMentionCopy;
}): string {
  const name = summary.name?.trim();
  let title: string;
  switch (summary.kind) {
    case "channel":
    case "private-channel":
      title = `#${name || summary.id}`;
      break;
    case "dm":
      title = name || copy.directMessage;
      break;
    case "group-dm":
      title = name || copy.groupMessage;
      break;
  }

  const label = sanitizeComposerContextLabel(title, "slack");
  if (ref.threadTs === undefined) return label;

  const suffix = ` · ${copy.thread}`;
  const nameBudget = Math.max(0, COMPOSER_CONTEXT_LABEL_MAX_CHARS - suffix.length);
  const truncated = label.slice(0, nameBudget).replace(/[\uD800-\uDBFF]$/u, "");
  return sanitizeComposerContextLabel(`${truncated}${suffix}`, "slack");
}

export function latestMentionTargetThread<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  sortOrder: SidebarThreadSortOrder,
  now: string,
): T | null {
  return (
    sortThreads(
      threads.filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.archivedAt === null &&
          thread.settledOverride !== "settled" &&
          !effectiveSnoozed(thread, { now }),
      ),
      sortOrder,
    )[0] ?? null
  );
}

export function mentionRouteTargetOnEnvironment(
  routeTarget: ThreadRouteTarget | null,
  environmentId: EnvironmentId,
): ThreadRouteTarget | null {
  if (routeTarget === null) return null;
  const openEnvironmentId =
    routeTarget.kind === "server"
      ? routeTarget.threadRef.environmentId
      : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)?.environmentId;
  return openEnvironmentId === environmentId ? routeTarget : null;
}

export function mentionComposerTarget(
  routeTarget: ThreadRouteTarget,
  queuedEditDraftId: DraftId | null,
): ComposerThreadTarget {
  if (routeTarget.kind === "draft") return routeTarget.draftId;
  return queuedEditDraftId ?? routeTarget.threadRef;
}

/**
 * A composer with a pending question shows the answer box, whose text never carries a Slack record.
 * The shell flag answers for a thread whose details are not loaded; it also covers secret requests.
 */
export function isAnsweringQuestion(
  projection: Pick<ThreadStructure, "runtimeRequests" | "turnItems"> | null,
  shell: Pick<EnvironmentThreadShell, "hasPendingUserInput"> | null,
): boolean {
  return (
    shell?.hasPendingUserInput === true ||
    (projection !== null && derivePendingThreadRequests(projection).userInputs.length > 0)
  );
}
