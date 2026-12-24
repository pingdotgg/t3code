import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { textDirection } from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import type { IssueListEntry } from "@t3tools/contracts/issue";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { ExternalLink } from "lucide";

import { LinkButton, LucideIcon, Skeleton, type SkeletonShape } from "../../ui/index.ts";
import {
  ActorLabel,
  HostMark,
  IssueStateGlyph,
  LabelChip,
  META_LINE_CLASS,
  MetaDot,
  providerPresentation,
} from "../pullRequest/presentation.ts";

const bar = <M>(h: Html.H<M>, size: string, shape: SkeletonShape = "tag") =>
  Skeleton(h, { shape }).class("block", size);

/** apps/web's IssueDetailGhost: the panel while its detail loads, showing what the list row knows. */
export function IssueDetailGhost<M>(
  h: Html.H<M>,
  seed: IssueListEntry | null,
  m: Messages,
  nowMs: number,
) {
  const META_ROW = "flex min-h-6 flex-wrap items-center gap-1.5 text-xs text-muted-foreground";
  return h.div
    .attr("role", "status")
    .attr("aria-label", m(msg("Loading issue")))
    .class(
      "scrollbar-gutter-both flex h-full min-h-0 flex-col gap-4 overflow-hidden px-4 pt-3 pb-4",
    )
    .children(
      seed === null
        ? [
            h.div
              .class("flex h-7 items-center gap-2")
              .children(bar(h, "size-4", "pill"), bar(h, "h-3 w-12"), bar(h, "h-3 w-32")),
            bar(h, "h-5 w-3/4"),
            bar(h, "h-3 w-48"),
            bar(h, "h-3 w-32"),
          ]
        : [
            h.div.class("flex min-h-7 min-w-0 items-center gap-2 sm:min-h-6").children(
              IssueStateGlyph(h, seed.state),
              h.span
                .class("shrink-0 font-mono text-xs text-muted-foreground")
                .children(seed.displayKey),
              h.span
                .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
                .children(HostMark(h, seed.tracker, "mr-1 inline size-3 align-[-2px]"), seed.scope),
              LinkButton(h, { href: seed.url, variant: "ghost", size: "icon-xs" })
                .attr(
                  "aria-label",
                  m(msg`Open on ${{ provider: providerPresentation(seed.tracker).name }}`),
                )
                .children(LucideIcon(h, ExternalLink, { size: 14 })),
            ),
            // Leaves room for the edit button, so the title wraps the same once loaded.
            h.h2
              .class("pr-7 text-base font-semibold leading-snug")
              .attr("dir", textDirection(seed.title))
              .children(seed.title),
            h.span
              .class(META_LINE_CLASS, "text-xs text-muted-foreground")
              .children(
                ActorLabel(h, seed.author, { emphasis: true }),
                MetaDot(h),
                h.span.children(
                  m(msg`opened ${{ time: formatRelativeTimeLabel(seed.createdAt, m, nowMs) }}`),
                ),
                seed.closedAt ? MetaDot(h) : null,
                seed.closedAt
                  ? h.span.children(
                      m(msg`closed ${{ time: formatRelativeTimeLabel(seed.closedAt, m, nowMs) }}`),
                    )
                  : null,
              ),
            h.div.class(META_ROW).children(
              h.span.class("shrink-0").children(m(msg("Labels"))),
              seed.labels.length === 0
                ? h.span.children(m(msg({ context: "no labels" })`none`))
                : null,
              seed.labels.map((label) => LabelChip(h, label).key(label.name)),
            ),
            h.div.class(META_ROW).children(
              h.span.class("shrink-0").children(m(msg("Assignees"))),
              seed.assignees.length === 0
                ? h.span.children(m(msg({ context: "no assignees" })`none`))
                : null,
              seed.assignees.map((actor) => h.span.key(actor.login).children(ActorLabel(h, actor))),
            ),
          ],
      h.div.class("flex flex-col gap-4").children(
        h.div
          .class("flex flex-col gap-2.5 rounded-lg border border-border/60 p-3")
          .children(
            bar(h, "h-3 w-20"),
            bar(h, "h-3.5 w-full"),
            bar(h, "h-3.5 w-5/6"),
            bar(h, "h-3.5 w-2/3"),
            bar(h, "h-3.5 w-3/4"),
          ),
        bar(h, "h-3 w-16"),
        [0, 1].map((row) =>
          h.div
            .key(String(row))
            .class("flex items-start gap-2")
            .children(
              bar(h, "size-5 shrink-0", "pill"),
              h.div
                .class("flex-1 space-y-1.5")
                .children(bar(h, "h-3 w-1/3"), bar(h, "h-3 w-full"), bar(h, "h-3 w-3/4")),
            ),
        ),
      ),
    );
}
