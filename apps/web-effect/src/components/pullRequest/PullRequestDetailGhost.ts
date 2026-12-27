import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type * as View from "effect/ui/View";
import { textDirection } from "@t3tools/shared/textDirection";
import type * as Html from "effect/ui/html/Html";
import type { PullRequestListEntry } from "@t3tools/contracts/pullRequest";
import { msg, select } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import {
  ArrowLeft,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  FileDiff,
  Tag,
  UserPlus,
  Users,
} from "lucide";

import {
  Button,
  LucideIcon,
  SegmentedControl,
  Skeleton,
  type SkeletonShape,
} from "../../ui/index.ts";
import {
  ActorLabel,
  ChecksStateGlyph,
  DiffStat,
  LabelChip,
  pullRequestCheckoutCommand,
  pullRequestStateKey,
  changeRequestTerm,
} from "./presentation.ts";

const bar = <M>(h: Html.H<M>, size: string, shape: SkeletonShape = "tag") =>
  Skeleton(h, { shape }).class("block", size);

const STATE_TONE = {
  open: "text-emerald-600 dark:text-emerald-300/90",
  draft: "text-zinc-500 dark:text-zinc-400/80",
  closed: "text-red-600 dark:text-red-300/90",
  merged: "text-violet-600 dark:text-violet-300/90",
} as const;

const META_ROW =
  "grid min-h-7 min-w-0 grid-cols-[6rem_minmax(0,1fr)] items-center gap-2 text-xs sm:min-h-6";

/**
 * apps/web's PullRequestDetailGhost: the panel while its detail loads, painted at once from what
 * the list row knows, laid out as the loaded header so nothing jumps when it arrives.
 */
export function PullRequestDetailGhost<M>(
  h: Html.H<M>,
  options: {
    readonly seed: PullRequestListEntry | null;
    readonly number: number;
    readonly tabs: ReadonlyArray<{ readonly value: string; readonly label: string }>;
    /** apps/web's ghost actions: Check out, once the list row says what to check out. */
    readonly actions?: View.Content<M> | undefined;
    readonly m: Messages;
    readonly nowMs: number;
  },
) {
  const { seed, m, nowMs } = options;
  const term = changeRequestTerm(seed?.provider);
  const checkout = seed === null ? null : pullRequestCheckoutCommand(seed);
  // Passing list rollups can omit workflows awaiting approval; only failing or pending show early.
  const checks =
    seed?.checksState === "failing" || seed?.checksState === "pending" ? seed.checksState : null;
  return h.div
    .attr("role", "status")
    .attr(
      "aria-label",
      m(
        msg`Loading ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
    )
    .class("flex h-full min-h-0 flex-col overflow-hidden bg-background")
    .children(
      h.div
        .class(
          "@container/pr-header grid min-w-0 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 border-b border-border/60",
        )
        .children(
          h.div
            .class(
              "flex h-7 min-w-0 items-center gap-1 overflow-hidden pl-4 text-sm text-muted-foreground sm:text-xs",
            )
            .children(
              seed === null
                ? [
                    bar(h, "h-3 w-24"),
                    h.span
                      .class("shrink-0 text-xs text-muted-foreground")
                      .children(`#${options.number}`),
                  ]
                : [
                    h.span.class("min-w-0 truncate font-medium").children(seed.repository),
                    h.span
                      .class(
                        "inline-flex shrink-0 items-center gap-0.5 font-medium",
                        STATE_TONE[pullRequestStateKey(seed.state, seed.isDraft)],
                      )
                      .children(`#${seed.number}`, LucideIcon(h, ExternalLink, { size: 10 })),
                  ],
            ),
          h.div.class("mr-4 flex h-7 shrink-0 items-center justify-end gap-1").children(
            options.actions ?? bar(h, "h-6 w-16", "control"),
            Button(h, { variant: "ghost", size: "icon-xs", disabled: true })
              .attr(
                "aria-label",
                m(
                  msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} actions loading`,
                ),
              )
              .children(LucideIcon(h, Ellipsis, { size: 16 })),
          ),
          h.div.class("col-span-2 mt-1 min-w-0 px-4 pb-4").children(
            h.div
              .class("flex min-h-7 min-w-0 items-center sm:min-h-6")
              .children(
                seed === null
                  ? bar(h, "h-5 w-4/5 max-w-md")
                  : h.h1
                      .class(
                        "line-clamp-2 min-w-0 flex-1 wrap-anywhere text-base font-semibold leading-snug text-foreground",
                      )
                      .attr("dir", textDirection(seed.title))
                      .children(seed.title),
              ),
            h.div
              .class("mt-2 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground")
              .children(
                h.span
                  .class(
                    "flex max-w-[calc(100%-5rem)] shrink-0 items-center gap-1.5 whitespace-nowrap only:max-w-full",
                  )
                  .children(
                    seed === null
                      ? h.span
                          .class("flex items-center gap-1.5")
                          .children(bar(h, "size-4", "pill"), bar(h, "h-3 w-14"))
                      : ActorLabel(h, seed.author, { emphasis: true }),
                    h.span
                      .attr("aria-hidden", "true")
                      .class("shrink-0 text-muted-foreground/50")
                      .children("·"),
                    seed === null
                      ? bar(h, "h-3 w-16")
                      : h.span.children(
                          m(
                            msg({
                              context: "followed by a relative time such as 5m ago or just now",
                            })`updated ${{ time: formatRelativeTimeLabel(seed.updatedAt, m, nowMs) }}`,
                          ),
                        ),
                  ),
                checkout === null
                  ? null
                  : h.span
                      .class(
                        "ml-auto grid w-fit min-w-0 max-w-full shrink rounded px-1 py-0.5 font-mono",
                      )
                      .children(h.code.class("min-w-0 truncate").children(checkout)),
              ),
            h.div
              .class("mt-4 flex min-h-5 min-w-0 items-center gap-2 text-xs text-muted-foreground")
              .children(
                h.span
                  .class(
                    "flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs text-muted-foreground/70",
                  )
                  .children(
                    h.span
                      .class("inline-flex min-w-0 max-w-[40%] shrink-0 items-center gap-1")
                      .children(
                        seed === null
                          ? bar(h, "h-3 w-12")
                          : h.code
                              .class("flex min-w-0")
                              .children(h.span.class("truncate").children(seed.baseBranch)),
                      ),
                    LucideIcon(h, ArrowLeft, { size: 14 }).attr(
                      "class",
                      "size-3.5 shrink-0 opacity-60",
                    ),
                    seed === null
                      ? bar(h, "h-3 w-32 flex-1")
                      : h.code.class("min-w-0 truncate px-1 py-0.5").children(seed.headBranch),
                  ),
                h.span
                  .class("ml-auto inline-flex shrink-0 items-baseline justify-end gap-2")
                  .children(
                    h.span
                      .class("inline-flex min-w-16 items-baseline justify-end gap-1.5")
                      .children(LucideIcon(h, FileDiff, { size: 14 }), bar(h, "h-3 w-10")),
                    seed === null
                      ? bar(h, "h-3 w-20")
                      : DiffStat(h, m, seed, "shrink-0 font-mono text-2xs"),
                  ),
              ),
          ),
          h.nav
            .class(
              "col-span-2 flex min-w-0 flex-wrap items-center gap-2 border-t border-border/60 px-4 py-2",
            )
            .attr("inert", "")
            .children(
              SegmentedControl(h, {
                key: "ghost-tabs",
                label: m(msg("Pull request tabs")),
                value: options.tabs[0]?.value ?? "summary",
                options: options.tabs,
                onChange: () => undefined,
              }),
              h.span
                .class(
                  "ml-auto flex h-4 min-w-0 flex-1 items-center justify-end gap-x-1.5 overflow-hidden text-xs text-muted-foreground",
                )
                .children(
                  checks === null
                    ? [bar(h, "my-px size-3.5", "pill"), bar(h, "h-3 w-28")]
                    : ChecksStateGlyph(h, checks, m),
                ),
            ),
        ),
      h.div.class("min-h-0 flex-1 overflow-hidden").children(
        h.section.class("px-4 pt-2.5 pb-1").children(
          h.div.class("space-y-2").children(
            h.div.class(META_ROW).children(
              h.span
                .class("flex items-center gap-1.5 text-muted-foreground")
                .children(LucideIcon(h, Users, { size: 14 }), m(msg("Reviewers"))),
              h.span.class("flex min-w-0 items-center gap-1.5 text-foreground").children(
                bar(h, "h-3 w-10"),
                Button(h, { variant: "ghost", size: "icon-xs", disabled: true })
                  .attr("aria-label", m(msg("Reviewers loading")))
                  .children(LucideIcon(h, UserPlus, { size: 14 })),
              ),
            ),
            h.div.class(META_ROW).children(
              h.span
                .class("flex items-center gap-1.5 text-muted-foreground")
                .children(LucideIcon(h, Tag, { size: 14 }), m(msg("Labels"))),
              h.span.class("flex min-w-0 flex-wrap items-center gap-1 text-foreground").children(
                seed === null
                  ? [bar(h, "h-4.5 w-24"), bar(h, "h-4.5 w-20")]
                  : seed.labels.length === 0
                    ? h.span
                        .class("text-muted-foreground")
                        .children(m(msg({ context: "no labels" })`None`))
                    : seed.labels.map((label) =>
                        LabelChip(h, label, {
                          size: "default",
                          wide: true,
                        }).key(label.name),
                      ),
                Button(h, { variant: "ghost", size: "icon-xs", disabled: true })
                  .attr("aria-label", m(msg("Labels loading")))
                  .children(LucideIcon(h, Tag, { size: 14 })),
              ),
            ),
          ),
        ),
        h.section.children(
          h.div
            .class("sticky top-0 z-10 flex w-full items-center bg-background pr-4")
            .children(
              h.div
                .class(
                  "flex min-w-0 flex-1 items-center gap-1.5 px-4 py-3 text-left text-xs font-medium text-muted-foreground",
                )
                .children(
                  h.span.children(m(msg("Description"))),
                  h.span
                    .class("rotate-90 text-muted-foreground/60")
                    .children(LucideIcon(h, ChevronRight, { size: 14 })),
                ),
            ),
          h.div
            .class("space-y-3 px-4 pb-4")
            .children(
              bar(h, "h-5 w-40"),
              h.div
                .class("space-y-2")
                .children(
                  bar(h, "h-4 w-full"),
                  bar(h, "h-4 w-11/12"),
                  bar(h, "h-4 w-4/5"),
                  bar(h, "h-4 w-2/3"),
                ),
            ),
        ),
      ),
    );
}
