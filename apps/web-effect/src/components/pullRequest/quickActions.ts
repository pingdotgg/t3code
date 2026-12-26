import type { PullRequestAction, PullRequestProviderSummary } from "@t3tools/contracts/pullRequest";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg } from "gt-i18n";
import * as Schema from "effect/Schema";

import { failureReason } from "../../lib/failureReason.ts";
import type * as SourceControlApi from "../../services/SourceControlApi.ts";
import { pullRequestRefKey } from "./pullRequestRef.ts";

/** The quick actions a list row offers with Shift held, as apps/web's pullRequestQuickActions. */
export const QuickActionSchema = Schema.Literals(["close", "merge", "ready", "reopen"]);
export type QuickAction = typeof QuickActionSchema.Type;

export function quickActions(
  entry: Pick<SourceControlApi.ListedPullRequest, "state" | "isDraft">,
  hostActions: ReadonlySet<PullRequestAction>,
): ReadonlyArray<QuickAction> {
  const forState: ReadonlyArray<QuickAction> =
    entry.state === "merged"
      ? []
      : entry.state === "closed"
        ? ["reopen"]
        : entry.isDraft
          ? ["close", "ready"]
          : ["close", "merge"];
  return forState.filter((action) => hostActions.has(action));
}

const NONE: ReadonlySet<PullRequestAction> = new Set();

/** apps/web's pullRequestHostActions: what each host reported it can do, else its client's guess. */
export function hostActionsOf(providers: ReadonlyArray<PullRequestProviderSummary>) {
  const byHost = new Map(
    providers.flatMap((provider) =>
      provider.actions === undefined
        ? []
        : [[provider.host.toLowerCase(), new Set<PullRequestAction>(provider.actions)] as const],
    ),
  );
  return (
    entry: Pick<SourceControlApi.ListedPullRequest, "host" | "provider">,
  ): ReadonlySet<PullRequestAction> =>
    byHost.get(entry.host.toLowerCase()) ??
    sourceControlClients.find(entry.provider)?.changeRequestActionsWhenUnreported ??
    NONE;
}

/**
 * The rows a close sweep from `origin` to `target` closes: the rows between them, in reading
 * order, that `canClose` allows (apps/web's resolveSidebarSweepKeys).
 */
export function sweptRows(
  ordered: ReadonlyArray<SourceControlApi.ListedPullRequest>,
  origin: string,
  target: string,
  canClose: (entry: SourceControlApi.ListedPullRequest) => boolean,
): ReadonlyArray<SourceControlApi.ListedPullRequest> {
  const keys = ordered.map(pullRequestRefKey);
  const from = keys.indexOf(origin);
  const to = keys.indexOf(target);
  if (from === -1 || to === -1) return [];
  return ordered.slice(Math.min(from, to), Math.max(from, to) + 1).filter(canClose);
}

export const QUICK_ACTION_LABEL = {
  close: msg({ context: "verb, close a pull request" })`Close`,
  merge: msg({ context: "verb, merge a pull request" })`Merge`,
  ready: msg("Ready for review"),
  reopen: msg("Reopen"),
} as const;

export const quickActionNumbered = (action: QuickAction, number: number) =>
  action === "close"
    ? msg`Close #${{ number }}`
    : action === "merge"
      ? msg`Merge #${{ number }}`
      : action === "ready"
        ? msg`Ready for review #${{ number }}`
        : msg`Reopen #${{ number }}`;

export const QUICK_ACTION_IMMEDIATE = {
  close: msg("Close immediately"),
  merge: msg("Merge immediately"),
  ready: msg("Ready for review immediately"),
  reopen: msg("Reopen immediately"),
} as const;

/** apps/web's actionFailureHints: what a refusal usually means, when the host gave no reason. */
export const QUICK_ACTION_HINT = {
  close: msg("The host refused it. Check that you have write access, or that you opened it."),
  merge: msg(
    "The host refused the merge. Check that you have write access, that the checks it requires have passed, and that the branch is not conflicting.",
  ),
  ready: msg("The host refused it. Check that you have write access to this repository."),
  reopen: msg(
    "The host refused it. Check that you have write access, and that the branch still exists.",
  ),
} as const;

const OPERATION_PREFIX = /^(?:Pull request|Issue) operation \w+ failed:\s*/iu;
const HOST_LABELS = sourceControlClients.definitions
  .map((definition) => definition.label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
  .join("|");
const TOOL_NOISE = [
  new RegExp(`^(${HOST_LABELS})?\\s*(cli|api)?\\s*(command\\s*)?failed\\.?$`, "iu"),
  /^exited? with (code|status) \d+\.?$/iu,
  /^unknown error\.?$/iu,
];
const FAILURE_DETAIL_MAX = 320;

/**
 * apps/web's readableFailure: the host's own reason, without the operation prefix, or null when the
 * host said nothing useful (the caller shows its hint); long reasons end in an ellipsis.
 */
export function readableFailure(error: SourceControlApi.SourceControlError): string | null {
  const detail = failureReason(error.cause).replace(OPERATION_PREFIX, "").trim();
  if (detail.length === 0 || TOOL_NOISE.some((pattern) => pattern.test(detail))) return null;
  if (detail.length <= FAILURE_DETAIL_MAX) return detail;
  return `${[...detail]
    .slice(0, FAILURE_DETAIL_MAX - 1)
    .join("")
    .trimEnd()}…`;
}
