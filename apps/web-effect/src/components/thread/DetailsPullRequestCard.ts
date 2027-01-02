import type * as View from "effect/ui/View";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { textDirection } from "@t3tools/shared/textDirection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PullRequestDetail,
  PullRequestRef,
  type PullRequestCheck,
} from "@t3tools/contracts/pullRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part as gtPart, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { CircleCheck, CircleX, FileDiff, GitBranch, LoaderCircle, TriangleAlert } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetPullRequestChangeBreakdown } from "../../queries/GetPullRequestChangeBreakdown.ts";
import { LucideIcon } from "../../ui/index.ts";
import { ChangeBreakdownGrid } from "../pullRequest/ChangeBreakdownGrid.ts";
import {
  DiffStat,
  pullRequestStateLabel,
  PullRequestStateGlyph,
} from "../pullRequest/presentation.ts";

const Props = Schema.Struct({
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  detail: PullRequestDetail,
});

/** apps/web pullRequestDetail.logic `describePullRequestChecks`. */
function describeChecks(checks: ReadonlyArray<PullRequestCheck>, m: M): string {
  if (checks.length === 0) return m(msg("No checks reported"));
  const count = (statuses: ReadonlyArray<PullRequestCheck["status"]>) =>
    checks.filter((check) => statuses.includes(check.status)).length;
  const failed = count(["failure", "cancelled"]);
  const pending = count(["pending"]);
  const actionRequired = count(["action-required"]);
  const passed = count(["success"]);
  const total = checks.length;
  const parts: string[] = [];
  if (pending > 0) parts.push(m(msg`${{ pending }} of ${{ total }} running`));
  if (actionRequired > 0) {
    parts.push(m(msg`${{ actionRequired }} of ${{ total }} awaiting action`));
  }
  if (failed > 0) {
    parts.push(
      parts.length > 0
        ? m(msg`${{ failed }} failed`)
        : m(msg`${{ failed }} of ${{ total }} failing`),
    );
  }
  if (parts.length === 0) {
    return passed === total
      ? m(msg("All checks passed"))
      : m(msg`${{ passed }} of ${{ total }} passing`);
  }
  return parts.join(" · ");
}

/** apps/web pullRequestDetail.logic `classifyPullRequestChecks`. */
function classifyChecks(checks: ReadonlyArray<PullRequestCheck>) {
  if (checks.length === 0) return null;
  if (checks.some((check) => check.status === "failure" || check.status === "cancelled")) {
    return "failing" as const;
  }
  if (checks.some((check) => check.status === "pending" || check.status === "action-required")) {
    return "pending" as const;
  }
  return "passing" as const;
}

/**
 * apps/web ThreadDetailsPrRow's glass card: the pull request's state, branches, checks, a draft's
 * conflict, and its changed files with their split by kind, read only while the card is open.
 */
export const DetailsPullRequestCard = Html.component({
  name: "DetailsPullRequestCard",
  props: Props,
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
  reads: { i18n: I18n },
  queries: {
    breakdown: {
      query: GetPullRequestChangeBreakdown,
      args: ({ props }) =>
        props.detail.additions > 0 || props.detail.deletions > 0
          ? { environmentId: props.environmentId, ...props.reference }
          : undefined,
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => ({}),
    update: {},
    view: (h) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { detail } = h.props;
      const checks = classifyChecks(detail.checks);
      const conflicting = detail.state === "open" && detail.mergeability === "conflicting";
      const breakdown = Option.getOrNull(AsyncResult.value(h.queries.breakdown));
      const line = (glyph: View.Content<never>, body: View.Content<never>) =>
        h.div.class("flex min-w-0 items-center gap-2").children(glyph, body);
      const text = (content: string, dir?: "ltr") =>
        h.div.attr("dir", dir).class("min-w-0 truncate text-foreground/75").children(content);
      return h.div
        .attr("data-thread-details-pr-card", "")
        .class("flex min-w-0 max-w-80 flex-col gap-2 px-1 py-2 text-left")
        .children(
          h.div
            .class("flex min-w-0 items-baseline gap-1.5 text-xs leading-none")
            .children(
              h.span
                .class("min-w-0 truncate font-medium text-foreground")
                .attr("dir", textDirection(detail.title))
                .children(detail.title),
              h.span.class("shrink-0 text-muted-foreground").children(`#${detail.number}`),
            ),
          h.div
            .class("grid gap-1.5 pl-0.5 text-xs text-muted-foreground")
            .children(
              line(
                h.span
                  .class("inline-flex size-3 shrink-0 items-center [&_svg]:size-3")
                  .children(PullRequestStateGlyph(h, detail, m, 12)),
                text(pullRequestStateLabel(detail.state, detail.isDraft, m)),
              ),
              line(
                LucideIcon(h, GitBranch, { size: 12 }).attr("class", "size-3 shrink-0"),
                text(`${detail.baseBranch} ← ${detail.headBranch}`, "ltr"),
              ),
              detail.state === "open" && checks !== null
                ? line(
                    checks === "passing"
                      ? LucideIcon(h, CircleCheck, { size: 14 }).attr(
                          "class",
                          "size-3.5 shrink-0 text-success-foreground",
                        )
                      : checks === "failing"
                        ? LucideIcon(h, CircleX, { size: 14 }).attr(
                            "class",
                            "size-3.5 shrink-0 text-destructive",
                          )
                        : LucideIcon(h, LoaderCircle, { size: 14 }).attr(
                            "class",
                            "size-3.5 shrink-0 text-warning",
                          ),
                    text(describeChecks(detail.checks, m)),
                  )
                : null,
              detail.isDraft && conflicting
                ? h.div
                    .class("flex min-w-0 items-start gap-2 text-destructive")
                    .children(
                      LucideIcon(h, TriangleAlert, { size: 12 }).attr(
                        "class",
                        "mt-0.5 size-3 shrink-0",
                      ),
                      h.div
                        .class("min-w-0 flex-1 wrap-break-word")
                        .children(
                          m(msg`Merge conflicts with ${{ baseBranch: detail.baseBranch }}`),
                        ),
                    )
                : null,
              line(
                LucideIcon(h, FileDiff, { size: 12 }).attr("class", "size-3 shrink-0"),
                h.div
                  .class("flex min-w-0 items-baseline gap-1 truncate text-foreground/75")
                  .children(
                    m(
                      msg`${plural({ count: detail.changedFiles }, { one: gtPart`${{ formatted: detail.changedFiles.toLocaleString(h.reads.i18n.locale) }} file`, other: gtPart`${{ formatted: detail.changedFiles.toLocaleString(h.reads.i18n.locale) }} files` })}`,
                    ),
                    DiffStat(h, m, detail),
                  ),
              ),
              breakdown === null
                ? null
                : h.div
                    .class("pl-5 text-foreground/75")
                    .children(ChangeBreakdownGrid(h, m, breakdown)),
            ),
        );
    },
  })
  .pipe(Component.provide(GetPullRequestChangeBreakdown.layer));
