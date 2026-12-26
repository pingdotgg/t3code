import { textDirection } from "@t3tools/shared/textDirection";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import type * as Html from "effect/ui/html/Html";
import type {
  PullRequestAction,
  PullRequestActor,
  PullRequestCheck,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestLabel,
  PullRequestReaction,
  PullRequestReactionContent,
  PullRequestReviewDecision,
  PullRequestState,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  PULL_REQUEST_REACTION_ORDER,
  pullRequestReactionEmoji,
  pullRequestReactionName,
} from "@t3tools/client-runtime/pull-request-reactions";
import { mSource, msg, plural, part, select } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  CircleX,
  Eye,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  UserCheck,
  UserRound,
  UserRoundX,
} from "lucide";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Github, Gitlab, Ticket, TriangleAlert } from "lucide";
import {
  Badge,
  Button,
  LucideIcon,
  Skeleton,
  type SkeletonShape,
  Tooltip,
  type LucideIconNode,
} from "../../ui/index.ts";
import { localeOf } from "../../i18n/messages.ts";
import { diffCountsLabel } from "../../lib/diffStats.ts";
import { focusedClipboard } from "../../lib/ownerWindow.ts";

export const MUTED = "text-muted-foreground";

export const CARD_CLASS = "rounded-xl border border-border bg-card";

export const SECTION_TITLE_CLASS =
  "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";

/** A selectable row in a list pane: pull requests, issues, files. */
export const ROW_CLASS =
  "flex w-full cursor-pointer flex-col gap-1 rounded-lg px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [content-visibility:auto] [contain-intrinsic-block-size:56px]";

export const rowStateClass = (selected: boolean) =>
  selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/60";

/** A checkable row inside a picker panel. */
export const PICKER_ROW_CLASS =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent";

export type StateKey = PullRequestState | "draft";

export function pullRequestStateKey(state: PullRequestState, isDraft: boolean): StateKey {
  return state === "open" && isDraft ? "draft" : state;
}

const STATE_LABEL: Record<StateKey, Marked> = {
  open: msg({ context: "pull request state" })`Open`,
  draft: msg({ context: "pull request state" })`Draft`,
  closed: msg({ context: "pull request state" })`Closed`,
  merged: msg({ context: "pull request state" })`Merged`,
};

const STATE_BADGE: Record<StateKey, "success" | "outline" | "info" | "error"> = {
  open: "success",
  draft: "outline",
  merged: "info",
  closed: "error",
};

export function pullRequestStateLabel(
  state: PullRequestState,
  isDraft: boolean,
  m: Messages = mSource,
): string {
  return m(STATE_LABEL[pullRequestStateKey(state, isDraft)]);
}

export function StateBadge<M>(
  h: Html.H<M>,
  input: { readonly state: PullRequestState; readonly isDraft: boolean },
  m: Messages = mSource,
) {
  const key = pullRequestStateKey(input.state, input.isDraft);
  return Badge(h, { variant: STATE_BADGE[key], size: "sm" }).children(m(STATE_LABEL[key]));
}

export function IssueStateBadge<M>(
  h: Html.H<M>,
  state: { readonly category: "open" | "closed"; readonly name: string },
) {
  return Badge(h, { variant: state.category === "open" ? "success" : "info", size: "sm" }).children(
    state.name,
  );
}

const CHECK_STATUS: Record<PullRequestCheckStatus, { label: Marked; tone: string; glyph: string }> =
  {
    success: {
      label: msg({ context: "check status" })`Passed`,
      tone: "text-success-foreground",
      glyph: "✓",
    },
    failure: {
      label: msg({ context: "check status" })`Failed`,
      tone: "text-destructive",
      glyph: "✕",
    },
    pending: {
      label: msg({ context: "check status" })`Running`,
      tone: "text-warning",
      glyph: "●",
    },
    "action-required": { label: msg("Awaiting action"), tone: "text-warning", glyph: "!" },
    skipped: { label: msg({ context: "check status" })`Skipped`, tone: MUTED, glyph: "-" },
    neutral: { label: msg({ context: "check status" })`Neutral`, tone: MUTED, glyph: "○" },
    cancelled: { label: msg({ context: "check status" })`Cancelled`, tone: MUTED, glyph: "⊘" },
  };

export function checkStatusPresentation(status: PullRequestCheckStatus) {
  return CHECK_STATUS[status];
}

const CHECKS_STATE: Record<PullRequestChecksState, { label: string; tone: string; glyph: string }> =
  {
    passing: { label: msg("All checks have passed"), tone: "text-success-foreground", glyph: "✓" },
    failing: {
      label: msg("Some checks were not successful"),
      tone: "text-destructive",
      glyph: "✕",
    },
    pending: { label: msg("Some checks haven't completed yet"), tone: "text-warning", glyph: "●" },
  };

export function checksStatePresentation(state: PullRequestChecksState) {
  return CHECKS_STATE[state];
}

export function checksSummary(
  checks: ReadonlyArray<PullRequestCheck>,
  m: Messages = mSource,
): {
  readonly state: PullRequestChecksState | null;
  readonly summary: string;
} {
  const real = checks.filter((check) => check.placeholder !== true);
  if (real.length === 0) return { state: null, summary: m(msg("No checks reported")) };
  const total = real.length;
  const failed = real.filter(
    (check) => check.status === "failure" || check.status === "cancelled",
  ).length;
  const awaiting = real.filter((check) => check.status === "action-required").length;
  const pending = real.filter((check) => check.status === "pending").length;
  const passed = real.filter((check) => check.status === "success").length;
  if (failed > 0)
    return { state: "failing", summary: m(msg`${{ failed }} of ${{ total }} failing`) };
  if (awaiting > 0) {
    return {
      state: "pending",
      summary: m(
        msg`${plural({ count: awaiting }, { one: part`${{ count: awaiting }} check awaiting action`, other: part`${{ count: awaiting }} checks awaiting action` })}`,
      ),
    };
  }
  if (pending > 0)
    return {
      state: "pending",
      summary: m(msg`${{ pending }} of ${{ total }} running`),
    };
  return {
    state: "passing",
    summary:
      passed === total
        ? m(msg("All checks passed"))
        : m(msg`${{ passed }} of ${{ total }} passing`),
  };
}

/** apps/web's ApprovalNote: an approval from someone without write access is only advisory. */
export const APPROVAL_NOTE = msg(
  "Without write access, your approval is visible but doesn't count toward required reviews.",
);

const REVIEW_DECISION: Record<PullRequestReviewDecision, { label: Marked; tone: string }> = {
  approved: {
    label: msg({ context: "review decision" })`Approved`,
    tone: "text-success-foreground",
  },
  "changes-requested": { label: msg("Changes requested"), tone: "text-destructive" },
  "review-required": { label: msg("Awaiting review"), tone: "text-warning" },
};

export function reviewDecisionPresentation(decision: PullRequestReviewDecision) {
  return REVIEW_DECISION[decision];
}

/** apps/web's pullRequestLabelColor: the host's hex color as a CSS color, or null. */
export function labelColor(color: string | null): string | null {
  const hex = color?.trim().replace(/^#/, "") ?? "";
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex}` : null;
}

/** A host label, tinted with the label's own color where the host gives one. */
export function LabelChip<M>(
  h: Html.H<M>,
  label: Pick<PullRequestLabel, "name" | "color" | "description">,
  options: {
    /** apps/web's overflow count ("+2"), carried inside the last chip shown. */
    readonly more?: number;
    /** Hides the overflow count where the next chip shows, as apps/web's row label slots do. */
    readonly moreClass?: string;
    /** Room for a longer name, where the chip has a row to itself. */
    readonly wide?: boolean;
    readonly size?: "sm" | "default";
  } = {},
) {
  const color = labelColor(label.color);
  const more = options.more ?? 0;
  const chip = Badge(h, {
    variant: color === null ? "secondary" : "label",
    size: options.size ?? "sm",
    shrink: true,
  })
    .class(options.wide === true ? "max-w-48" : "max-w-40")
    .attr("title", label.description ?? undefined)
    .children(
      h.span.class("truncate").attr("dir", textDirection(label.name)).children(label.name),
      label.description ? h.span.class("sr-only").children(`: ${label.description}`) : null,
      more > 0 ? h.span.class("shrink-0", options.moreClass ?? "").children(`+${more}`) : null,
    );
  return color === null ? chip : chip.attr("style", `--label:${color}`);
}

/**
 * The login's initial, with the avatar over it as a background image: one that fails to load
 * draws nothing (an `<img>` would draw a broken-image icon), so the initial shows, as apps/web's
 * `onError` fallback does.
 */
export function ActorAvatar<M>(h: Html.H<M>, actor: PullRequestActor | null, size = 14) {
  const login = actor?.login ?? "ghost";
  return AvatarMark(h, { url: actor?.avatarUrl ?? null, label: login, size });
}

export function AvatarMark<M>(
  h: Html.H<M>,
  options: {
    readonly url: string | null;
    readonly label: string;
    readonly size: number;
    /** The initial's size; by default it scales with the avatar. */
    readonly fontSize?: number;
  },
) {
  const { url, label, size } = options;
  const fontSize = options.fontSize ?? Math.round(size * 0.55);
  return h.span
    .attr("aria-hidden", "true")
    .attr("style", `width:${size}px;height:${size}px;font-size:${fontSize}px`)
    .class(
      "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted font-medium uppercase text-muted-foreground",
    )
    .children(
      [...label][0] ?? "",
      url
        ? h.span
            .class("absolute inset-0 rounded-full bg-cover bg-center")
            .style({ backgroundImage: `url(${JSON.stringify(url)})` })
        : null,
    );
}

/** `emphasis` is apps/web's detail-header label: a wider gap and the login in the foreground. */
export function ActorLabel<M>(
  h: Html.H<M>,
  actor: PullRequestActor | null,
  options: { readonly emphasis?: boolean } = {},
) {
  const login = actor?.login ?? "ghost";
  return h.span
    .class("inline-flex min-w-0 items-center", options.emphasis ? "gap-1.5" : "gap-1")
    .attr("title", actor?.name && actor.name !== login ? `${actor.name} (@${login})` : login)
    .children(
      ActorAvatar(h, actor),
      h.span
        .class("truncate", options.emphasis ? "font-medium text-foreground" : "")
        .children(login),
    );
}

/** apps/web's PullRequestMetaLine: the muted dot between two segments of a meta line. */
export const MetaDot = <M>(h: Html.H<M>) =>
  h.span.attr("aria-hidden", "true").class("shrink-0 text-muted-foreground/50").children("·");

/** apps/web's PullRequestMetaLine container. */
export const META_LINE_CLASS = "flex min-w-0 items-center gap-1.5";

export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** apps/web's PullRequestDiffStat: nothing when no line changed. */
export function DiffStat<M>(
  h: Html.H<M>,
  m: Messages,
  input: { readonly additions: number; readonly deletions: number },
  className = "font-mono",
) {
  if (input.additions === 0 && input.deletions === 0) return null;
  const formatCount = new Intl.NumberFormat(localeOf(m)).format;
  return h.span
    .attr("role", "group")
    .attr("aria-label", diffCountsLabel(m, input))
    .class("inline-flex items-baseline gap-1 tabular-nums", className)
    .children(
      h.span
        .attr("aria-hidden", "true")
        .class("text-success-foreground")
        .children(`+${formatCount(input.additions)}`),
      h.span
        .attr("aria-hidden", "true")
        .class("text-destructive")
        .children(`-${formatCount(input.deletions)}`),
    );
}

/** A section heading with optional controls on the right. */
export function SectionHeader<M>(h: Html.H<M>, title: string) {
  return h.div
    .class("flex flex-wrap items-center justify-between gap-2")
    .children(h.h3.class(SECTION_TITLE_CLASS).children(title));
}

/**
 * The reactions a comment or body carries, each a toggle, plus the picker of the ones it lacks.
 * `onToggle` gets the reaction and whether the viewer now reacts with it.
 */
export function ReactionBar<M>(
  h: Html.H<M>,
  input: {
    readonly reactions: ReadonlyArray<PullRequestReaction> | undefined;
    readonly canReact: boolean;
    readonly pickerOpen: boolean;
    readonly onToggle: (content: PullRequestReactionContent, reacted: boolean) => M;
    readonly onTogglePicker: M;
    readonly m: Messages;
  },
) {
  const m = input.m;
  const reactions = input.reactions ?? [];
  if (reactions.length === 0 && !input.canReact) return null;
  const present = new Set(reactions.map((reaction) => reaction.content));
  return h.div.class("mt-2 flex flex-wrap items-center gap-1").children(
    reactions.map((reaction) =>
      Button(h, {
        variant: reaction.viewerHasReacted ? "secondary" : "outline",
        size: "micro",
        disabled: !input.canReact,
        onPress: input.onToggle(reaction.content, !reaction.viewerHasReacted),
      })
        .key(reaction.content)
        .class(
          reaction.viewerHasReacted
            ? "forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : undefined,
        )
        .attr("aria-pressed", reaction.viewerHasReacted ? "true" : "false")
        .attr(
          "aria-label",
          m(
            msg({
              context: "reaction button: reaction name and how many people used it",
            })`${{ reaction: pullRequestReactionName(reaction.content, m) }}, ${{ count: reaction.count }}`,
          ),
        )
        .children(`${pullRequestReactionEmoji(reaction.content)} ${reaction.count}`),
    ),
    input.canReact
      ? Button(h, { variant: "ghost-muted", size: "micro", onPress: input.onTogglePicker })
          .attr("aria-label", m(msg("Add a reaction")))
          .attr("aria-expanded", input.pickerOpen ? "true" : "false")
          .children("☺+")
      : null,
    input.canReact && input.pickerOpen
      ? h.span
          .class("inline-flex items-center gap-0.5 rounded-md border border-border p-0.5")
          .children(
            PULL_REQUEST_REACTION_ORDER.filter((content) => !present.has(content)).map((content) =>
              Button(h, {
                variant: "ghost",
                size: "icon-micro",
                onPress: input.onToggle(content, true),
              })
                .key(`pick:${content}`)
                .attr("aria-label", pullRequestReactionName(content, m))
                .children(pullRequestReactionEmoji(content)),
            ),
          )
      : null,
  );
}

/** Writes text to the clipboard; `label` is the notice to show once it is copied. */
export class CopyToClipboard extends Command.Service<CopyToClipboard>()(
  "sourceControl/CopyToClipboard",
  {
    args: { text: Schema.String, label: Schema.String },
    success: Schema.Struct({ label: Schema.String, copied: Schema.Boolean }),
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text, label }) =>
      Effect.sync(() => {
        const clipboard = typeof navigator === "undefined" ? undefined : focusedClipboard();
        if (clipboard?.writeText === undefined) return { label, copied: false };
        // The write settles after the message; a refused write is rare and only loses the copy.
        void clipboard.writeText(text).catch(() => undefined);
        return { label, copied: true };
      }),
    ),
  );
}

/** apps/web's changeRequestTermKind: the noun translated sentences pick for the host. */
export type ChangeRequestTerm = "mr" | "cr" | "pr";

export function changeRequestTerm(
  provider: SourceControlProviderKind | null | undefined,
): ChangeRequestTerm {
  const singular = sourceControlClients.get(provider ?? undefined).changeRequest.singular;
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
}

export function actionSuccess(action: PullRequestAction, term: ChangeRequestTerm): Marked {
  switch (action) {
    case "merge":
      return msg("Merge requested");
    case "ready":
      return msg("Marked ready for review");
    case "draft":
      return msg("Converted to draft");
    case "close":
      return msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} closed`;
    case "reopen":
      return msg`${select({ term }, { mr: "Merge request", cr: "Change request", other: "Pull request" })} reopened`;
    case "update-branch":
      return msg("Branch updated with the base branch");
    case "enable-auto-merge":
      return msg("Auto-merge enabled");
    case "disable-auto-merge":
      return msg("Auto-merge disabled");
    case "revert":
      return msg`Revert ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })} opened`;
    case "delete-branch":
      return msg("Branch deleted");
    case "approve-workflows":
      return msg("Workflows approved");
  }
}

export function actionFailure(action: PullRequestAction, term: ChangeRequestTerm): Marked {
  switch (action) {
    case "merge":
      return msg`Could not merge this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`;
    case "ready":
      return msg("Could not mark this ready for review");
    case "draft":
      return msg("Could not convert this to a draft");
    case "close":
      return msg`Could not close this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`;
    case "reopen":
      return msg`Could not reopen this ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`;
    case "update-branch":
      return msg("Could not update this branch");
    case "enable-auto-merge":
      return msg("Could not enable auto-merge");
    case "disable-auto-merge":
      return msg("Could not disable auto-merge");
    case "revert":
      return msg`Could not open a revert ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`;
    case "delete-branch":
      return msg("Could not delete this branch");
    case "approve-workflows":
      return msg("Could not approve workflows");
  }
}

/** The actions the host offers for this pull request and the viewer may run. */
export function allowedActions(detail: {
  readonly capabilities: { readonly actions: ReadonlyArray<PullRequestAction> };
  readonly viewerPermissions: { readonly actions: ReadonlyArray<PullRequestAction> };
}): ReadonlySet<PullRequestAction> {
  const granted = new Set(detail.viewerPermissions.actions);
  return new Set(detail.capabilities.actions.filter((action) => granted.has(action)));
}

/** Moves a list selection one step with j/k or the arrow keys; null when the key is not one. */
export function listNavigationStep(key: string): -1 | 1 | null {
  switch (key) {
    case "ArrowDown":
    case "j":
      return 1;
    case "ArrowUp":
    case "k":
      return -1;
    default:
      return null;
  }
}

const STATE_GLYPH = {
  open: { Icon: GitPullRequestArrow, tone: "text-emerald-600 dark:text-emerald-300/90" },
  draft: { Icon: GitPullRequestDraft, tone: "text-zinc-500 dark:text-zinc-400/80" },
  closed: { Icon: GitPullRequestClosed, tone: "text-red-600 dark:text-red-300/90" },
  merged: { Icon: GitMerge, tone: "text-violet-600 dark:text-violet-300/90" },
} as const;

/** The tint of a pull request's state, as its glyph has it. */
export const pullRequestStateTone = (state: PullRequestState, isDraft: boolean) =>
  STATE_GLYPH[pullRequestStateKey(state, isDraft)].tone;

/** apps/web's state glyph: a lucide pull request icon tinted by state, named for readers. */
export function PullRequestStateGlyph<M>(
  h: Html.H<M>,
  input: { readonly state: PullRequestState; readonly isDraft: boolean },
  m: Messages = mSource,
  size = 16,
) {
  const key = pullRequestStateKey(input.state, input.isDraft);
  const glyph = STATE_GLYPH[key];
  return h.span
    .class("inline-flex shrink-0", glyph.tone)
    .attr("title", m(STATE_LABEL[key]))
    .children(LucideIcon(h, glyph.Icon, { size, label: m(STATE_LABEL[key]) }));
}

/** apps/web's PullRequestConflictGlyph: a badge on an open pull request's glyph while it conflicts. */
export function ConflictGlyph<M>(
  h: Html.H<M>,
  key: string,
  entry: {
    readonly state: PullRequestState;
    readonly isDraft: boolean;
    readonly mergeability?: string | undefined;
    readonly baseBranch?: string | undefined;
  },
  m: Messages = mSource,
) {
  if (entry.state !== "open" || entry.isDraft || entry.mergeability !== "conflicting") return null;
  const label = entry.baseBranch
    ? m(msg`Conflicts with ${{ baseBranch: entry.baseBranch }}`)
    : m(msg("Has conflicts"));
  return h.span.class("absolute -right-1 -bottom-1 inline-flex").children(
    Tooltip.Trigger(h, {
      key: `conflict:${key}`,
      label,
      render: (trigger) =>
        trigger(h.button.attr("type", "button"))
          .class("inline-flex shrink-0")
          .attr("aria-label", label)
          .children(
            LucideIcon(h, TriangleAlert).attr(
              "class",
              "size-3 shrink-0 fill-background text-destructive [stroke-width:2.5]",
            ),
          ),
    }),
  );
}

/** apps/web's IssueStateGlyph: open and completed share the open and merged pull request inks. */
export function IssueStateGlyph<M>(
  h: Html.H<M>,
  state: {
    readonly category: "open" | "closed";
    readonly name: string;
    readonly closeReason?: string | undefined;
  },
  size = 16,
) {
  const glyph =
    state.category === "open"
      ? { Icon: CircleDot, tone: STATE_GLYPH.open.tone }
      : state.closeReason !== undefined && state.closeReason !== "completed"
        ? { Icon: CircleSlash, tone: STATE_GLYPH.draft.tone }
        : { Icon: CircleCheck, tone: STATE_GLYPH.merged.tone };
  return h.span
    .class("inline-flex shrink-0", glyph.tone)
    .attr("title", state.name)
    .children(LucideIcon(h, glyph.Icon, { size, label: state.name }));
}

const CHECKS_GLYPH = {
  passing: { Icon: CircleCheck, tone: "text-emerald-600 dark:text-emerald-300/90" },
  failing: { Icon: CircleX, tone: "text-destructive" },
  pending: { Icon: CircleDot, tone: "text-amber-600 dark:text-amber-400/90" },
} as const;

export function ChecksStateGlyph<M>(
  h: Html.H<M>,
  state: PullRequestChecksState,
  m: Messages = mSource,
) {
  const label = m(CHECKS_STATE[state].label);
  return h.span
    .class("inline-flex shrink-0", CHECKS_GLYPH[state].tone)
    .attr("title", label)
    .children(LucideIcon(h, CHECKS_GLYPH[state].Icon, { size: 14, label }));
}

const REVIEW_GLYPH = {
  approved: { Icon: UserCheck, tone: "text-emerald-600 dark:text-emerald-300/90" },
  "changes-requested": { Icon: UserRoundX, tone: "text-amber-600/90 dark:text-amber-400/80" },
  "review-required": { Icon: UserRound, tone: "text-muted-foreground/60" },
} as const;

/** apps/web's PullRequestReviewDecisionGlyph; `labeled` shows the decision's words beside it. */
export function ReviewDecisionGlyph<M>(
  h: Html.H<M>,
  decision: PullRequestReviewDecision,
  m: Messages = mSource,
  labeled = false,
) {
  const label = m(REVIEW_DECISION[decision].label);
  return labeled
    ? h.span
        .attr("data-review-decision", decision)
        .class("inline-flex shrink-0 items-center gap-1")
        .children(
          h.span
            .class("inline-flex", REVIEW_GLYPH[decision].tone)
            .children(LucideIcon(h, REVIEW_GLYPH[decision].Icon, { size: 14 })),
          h.span.children(label),
        )
    : h.span
        .class("inline-flex shrink-0", REVIEW_GLYPH[decision].tone)
        .attr("title", label)
        .children(LucideIcon(h, REVIEW_GLYPH[decision].Icon, { size: 14, label }));
}

/**
 * apps/web's pullRequestRowStatus: what an open pull request waits on, in words. Failing checks
 * first, then conflicts, requested changes, a draft, your review, running checks, a missing
 * review, and last ready or passing. Null when there is nothing to say.
 */
export function PullRequestRowStatus<M, R = never>(
  h: Html.H<M>,
  entry: {
    readonly state: PullRequestState;
    readonly isDraft: boolean;
    readonly mergeability?: string | undefined;
    readonly baseBranch?: string | undefined;
    readonly checksState?: PullRequestChecksState | null | undefined;
    readonly reviewDecision?: PullRequestReviewDecision | null | undefined;
    readonly viewerReviewRequested?: boolean | undefined;
  },
  m: Messages = mSource,
  /** apps/web's checks popover around the checks' words, which list rows open. */
  checksPopover?: (state: PullRequestChecksState, label: string) => View.Content<M, R>,
) {
  if (entry.state !== "open") return null;
  const word = (icon: LucideIconNode, tone: string, label: string) =>
    h.span
      .attr("data-pull-request-row-status", "")
      .class("flex min-w-0 items-center gap-1")
      .attr("title", label)
      .children(
        h.span.class("inline-flex shrink-0", tone).children(LucideIcon(h, icon, { size: 12 })),
        h.span.class("truncate").children(label),
      );
  const checks = (label: string) =>
    entry.checksState == null
      ? null
      : checksPopover !== undefined
        ? checksPopover(entry.checksState, label)
        : word(CHECKS_GLYPH[entry.checksState].Icon, CHECKS_GLYPH[entry.checksState].tone, label);
  if (entry.checksState === "failing") return checks(m(msg("Checks failing")));
  // A draft's conflict outranks the draft here.
  if (entry.mergeability === "conflicting") {
    return word(
      TriangleAlert,
      "text-destructive",
      entry.baseBranch
        ? m(msg`Conflicts with ${{ baseBranch: entry.baseBranch }}`)
        : m(msg("Has conflicts")),
    );
  }
  const review = entry.reviewDecision == null ? null : entry.reviewDecision;
  if (review === "changes-requested") {
    return word(
      REVIEW_GLYPH[review].Icon,
      REVIEW_GLYPH[review].tone,
      m(REVIEW_DECISION[review].label),
    );
  }
  if (entry.isDraft) {
    return word(
      STATE_GLYPH.draft.Icon,
      STATE_GLYPH.draft.tone,
      pullRequestStateLabel(entry.state, true, m),
    );
  }
  if (entry.viewerReviewRequested === true) return word(Eye, "", m(msg("Your review")));
  if (entry.checksState === "pending") return checks(m(msg("Checks running")));
  if (review === "review-required") {
    return word(REVIEW_GLYPH[review].Icon, REVIEW_GLYPH[review].tone, m(msg("Review required")));
  }
  if (review === "approved") {
    return (
      checks(m(msg("Ready to merge"))) ??
      word(REVIEW_GLYPH[review].Icon, REVIEW_GLYPH[review].tone, m(REVIEW_DECISION[review].label))
    );
  }
  return checks(m(msg("Checks passing")));
}

/** apps/web's pullRequestCheckoutCommand: the host CLI's checkout line, or null when it has none. */
export function pullRequestCheckoutCommand(pullRequest: {
  readonly provider: string;
  readonly number: number;
  readonly headBranch: string;
  readonly url: string;
  readonly headRepositoryNameWithOwner?: string | null | undefined;
}): string | null {
  return sourceControlClients.get(pullRequest.provider).checkoutCommand({
    number: pullRequest.number,
    headBranch: pullRequest.headBranch,
    headRepositoryNameWithOwner: pullRequest.headRepositoryNameWithOwner ?? null,
    repositoryUrl:
      sourceControlClients.parseChangeRequestUrl(pullRequest.url)?.link.repositoryUrl ?? null,
  });
}

/** apps/web's 2xs step (11px), which this app's theme does not define. */
export const TEXT_2XS = "text-[0.6875rem] leading-[1rem]";

const KIND_ICON: Partial<Record<string, LucideIconNode>> = { github: Github, gitlab: Gitlab };

/**
 * apps/web's SourceControlIconArtwork: the host's own mark, else its lucide stand-in. Every copy of
 * a mark draws the same gradients, so a repeated id still paints the right one.
 */
export function HostMark<M>(h: Html.H<M>, kind: string, className: string) {
  const icon = sourceControlClients.find(kind)?.icon ?? null;
  if (icon === null) {
    return LucideIcon(h, providerPresentation(kind).icon).attr("class", className);
  }
  const prefix = `host-mark-${kind}`;
  const paint = (value: (typeof icon.paths)[number]["fill"]) =>
    value === undefined
      ? "none"
      : typeof value === "string"
        ? value
        : `url(#${prefix}-${value.gradient})`;
  return h
    .el("svg")
    .attrs({ viewBox: icon.viewBox, fill: "none" })
    .attr("aria-hidden", "true")
    .attr("class", className)
    .children(
      icon.gradients
        ? h.el("defs").children(
            icon.gradients.map((gradient) =>
              h
                .el("linearGradient")
                .key(gradient.id)
                .attrs({
                  id: `${prefix}-${gradient.id}`,
                  x1: String(gradient.x1),
                  y1: String(gradient.y1),
                  x2: String(gradient.x2),
                  y2: String(gradient.y2),
                  gradientUnits: "userSpaceOnUse",
                  ...(gradient.transform ? { gradientTransform: gradient.transform } : {}),
                })
                .children(
                  gradient.stops.map((stop) =>
                    h
                      .el("stop")
                      .key(String(stop.offset))
                      .attrs({
                        offset: String(stop.offset),
                        "stop-color": stop.color,
                        ...(stop.opacity === undefined
                          ? {}
                          : { "stop-opacity": String(stop.opacity) }),
                      }),
                  ),
                ),
            ),
          )
        : null,
      icon.paths.map((path, index) =>
        h
          .el("path")
          .key(String(index))
          .attrs({
            d: path.d,
            fill: paint(path.fill),
            ...(path.fillRule ? { "fill-rule": path.fillRule } : {}),
            ...(path.fillOpacity === undefined ? {} : { "fill-opacity": String(path.fillOpacity) }),
            ...(path.stroke ? { stroke: path.stroke } : {}),
            ...(path.strokeWidth === undefined ? {} : { "stroke-width": String(path.strokeWidth) }),
          }),
      ),
    );
}

/** A host or tracker kind's display name, as apps/web's source control presentation names it. */
export function providerPresentation(kind: string): { name: string; icon: LucideIconNode } {
  const definition = sourceControlClients.find(kind);
  return {
    name: definition?.label ?? (kind === "linear" ? "Linear" : kind),
    icon: KIND_ICON[kind] ?? (definition === undefined ? Ticket : GitPullRequestArrow),
  };
}

// A later chip shows from a wider row on; its slot is `contents` then, so the chip stays a row item.
const LABEL_SLOTS = [
  { slot: null, more: "@xl/pr-row-meta:hidden" },
  { slot: "hidden @xl/pr-row-meta:contents", more: "@3xl/pr-row-meta:hidden" },
  { slot: "hidden @3xl/pr-row-meta:contents", more: "" },
] as const;

/** apps/web's PullRequestRowLabels: one label, more as the row widens, the rest as "+N". */
export function RowLabels<M>(
  h: Html.H<M>,
  labels: ReadonlyArray<Pick<PullRequestLabel, "name" | "color" | "description">>,
) {
  if (labels.length === 0) return null;
  return h.span.class("flex min-w-0 items-center gap-1").children(
    LABEL_SLOTS.flatMap((slot, index) => {
      const label = labels[index];
      if (!label) return [];
      const chip = LabelChip(h, label, {
        more: labels.length - index - 1,
        moreClass: slot.more,
      });
      return [
        slot.slot === null
          ? chip.key(label.name)
          : h.span.key(label.name).class(slot.slot).children(chip),
      ];
    }),
  );
}

const GHOST_TITLE_WIDTHS = ["w-3/5", "w-2/5", "w-1/2", "w-2/3", "w-2/5", "w-3/5", "w-1/2"];
const GHOST_META_WIDTHS = ["w-2/5", "w-1/3", "w-2/5", "w-1/4", "w-1/3", "w-2/5", "w-1/3"];

/** apps/web's PullRequestListGhost: placeholder rows while a list loads, under an optional caption. */
export function ListGhost<M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly caption?: string | undefined;
    readonly rows?: number;
  },
) {
  const bar = (size: string, shape: SkeletonShape = "tag") =>
    Skeleton(h, { shape }).class("block", size);
  return h.div
    .attr("role", "status")
    .attr("aria-label", options.caption ?? options.label)
    .class("space-y-0.5")
    .children(
      options.caption === undefined
        ? null
        : h.p
            .class("px-3 pb-1 text-xs font-medium text-muted-foreground")
            .children(options.caption),
      Array.from({ length: options.rows ?? 7 }, (_, index) =>
        h.div
          .key(String(index))
          .class(
            "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-3 py-2.5",
          )
          .children(
            bar("size-4", "pill"),
            h.div
              .class("min-w-0 space-y-1.5")
              .children(
                bar(`h-4 ${GHOST_TITLE_WIDTHS[index % GHOST_TITLE_WIDTHS.length]}`),
                bar(`h-3.5 ${GHOST_META_WIDTHS[index % GHOST_META_WIDTHS.length]}`),
              ),
            h.div
              .class("flex flex-col items-end gap-1.5")
              .children(bar("h-3 w-12"), bar("h-3 w-16")),
          ),
      ),
    );
}
