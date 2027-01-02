import * as Query from "effect/ui/Query";
import * as Html from "effect/ui/html/Html";
import { changesBaseRefLabel } from "@t3tools/client-runtime/state/vcs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type VcsStatusResult } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { FileDiff } from "lucide";

import { localeOf } from "../../../i18n/messages.ts";
import { diffCountsLabel, diffTotal } from "../../../lib/diffStats.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { PlainButton, Skeleton, Tooltip } from "../../../ui/index.ts";
import * as DiffQueries from "../../panel/diffQueries.ts";
import { readDiffSelection } from "../../panel/diffSelection.ts";
import { ChangeBreakdownGrid } from "../../pullRequest/ChangeBreakdownGrid.ts";
import { icon, ROW } from "../detailsStyles.ts";
import { type VcsChanges } from "../vcs.ts";

// apps/web GitActionsControl's Changes row, shared by the thread's folder and each tracked
// repository in the details card.

/**
 * The branch diff's totals for a Changes row, from the Diff panel's own cache entry so opening
 * it after the row paints at once. The Diff panel's base applies only to the checkout it was
 * picked in: `repositoryPath` names a tracked one, null the thread's folder.
 */
export const loadBranchChanges = Effect.fn("loadBranchChanges")(
  function* (input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly threadId: ThreadId | null;
    readonly repositoryPath: string | null;
    /** Past the cached read: the agent may have changed the workspace since. */
    readonly fresh?: boolean | undefined;
  }) {
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    const selection =
      input.threadId === null
        ? null
        : readDiffSelection({ environmentId: input.environmentId, threadId: input.threadId });
    const client = yield* Stream.runHead(settings.clientSettings);
    const comparison = {
      environmentId: input.environmentId,
      cwd: input.cwd,
      baseRef:
        selection !== null && (selection.gitRepository ?? null) === input.repositoryPath
          ? selection.baseRef
          : "",
      ignoreWhitespace: Option.match(client, {
        onNone: () => true,
        onSome: (value) => value.diffIgnoreWhitespace,
      }),
    };
    if (input.fresh === true) yield* DiffQueries.invalidateBranchDiffTotals(comparison);
    return yield* DiffQueries.branchDiffTotals(comparison);
  },
  Effect.orElseSucceed((): VcsChanges | null => null),
);

export type BranchChangesContext =
  | DiffQueries.GitDiffQuery
  | Query.Cache
  | SettingsCoreApi.SettingsCoreApi;

/**
 * Null while git status loads: placeholders stand in for the totals rather than +0 -0.
 * `namesUncommitted` false leaves "Uncommitted" off, as apps/web's tracked-repository rows.
 */
export function changesRow<Msg>(
  h: Html.H<Msg>,
  m: M,
  changes: VcsChanges | null,
  status: VcsStatusResult | null,
  onPress: Msg,
  namesUncommitted = true,
) {
  const baseRef = changes?.baseRef ?? null;
  // apps/web: a lone origin's own name is dropped so the branch stays visible; the tooltip keeps
  // the full ref.
  const base =
    changes === null || (baseRef === null && !namesUncommitted)
      ? null
      : baseRef === null
        ? m(msg("Uncommitted"))
        : m(msg`vs ${{ ref: changesBaseRefLabel(baseRef, status) }}`);
  const baseTitle = baseRef === null ? base : m(msg`vs ${{ ref: baseRef }}`);
  const row = (trigger?: Tooltip.TriggerPart) =>
    PlainButton(h, { onPress, element: trigger?.(h.button) })
      .class(ROW)
      .children(
        icon(h, FileDiff),
        h.span.class("flex min-w-0 flex-1 items-baseline gap-1.5").children(
          h.span.class("shrink-0").children(m(msg("Changes"))),
          // A tooltip component nested in the row's button renders nothing, so the base names itself.
          base !== null &&
            h.span
              .attr("title", baseTitle ?? undefined)
              .class("min-w-0 truncate font-normal text-muted-foreground")
              .children(base),
          changes === null
            ? h.span
                .class("ml-auto flex shrink-0 items-center gap-2 self-center ps-2")
                .children(
                  Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
                  Skeleton(h, { shape: "pill" }).class("h-3 w-5"),
                  h.span.class("sr-only").children(m(msg("Loading totals"))),
                )
            : h.span
                .attr("role", "group")
                .attr(
                  "aria-label",
                  diffCountsLabel(m, {
                    additions: changes.insertions,
                    deletions: changes.deletions,
                  }),
                )
                .class("ml-auto flex shrink-0 items-baseline gap-2 ps-2 font-mono tabular-nums")
                .children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      changes.insertions
                        ? "text-diff-addition-foreground"
                        : "text-muted-foreground",
                    )
                    .children(`+${diffTotal(changes.insertions, localeOf(m))}`),
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      changes.deletions ? "text-diff-deletion-foreground" : "text-muted-foreground",
                    )
                    .children(`-${diffTotal(changes.deletions, localeOf(m))}`),
                ),
        ),
      );
  const breakdown = changes?.breakdown ?? null;
  if (
    changes === null ||
    breakdown === null ||
    (changes.insertions === 0 && changes.deletions === 0)
  )
    return row();
  return Tooltip.Trigger(h, {
    key: "changes",
    label: ChangeBreakdownGrid(h, m, breakdown, {
      additions: changes.insertions,
      deletions: changes.deletions,
    }),
    side: "bottom",
    render: row,
  });
}
