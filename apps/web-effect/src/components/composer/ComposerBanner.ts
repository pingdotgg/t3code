import { projectCloneProgressSummary } from "@t3tools/client-runtime/contract-labels";
import {
  codexFeedbackNotice,
  type CodexFeedbackSubmission,
} from "@t3tools/client-runtime/state/threads";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { limitRecoveryOwnsSnooze } from "@t3tools/client-runtime/state/thread-execution";
import { projectCloneDisplayName } from "@t3tools/contracts/projectClone";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
} from "@t3tools/shared/usageLimits";
import type * as Component from "effect/ui/Component";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  ArrowUpRight,
  Bookmark,
  Building,
  CircleAlert,
  GitBranch,
  MonitorUp,
  TriangleAlert,
  Download,
  Eraser,
  Gauge,
  Info,
  MessageSquare,
  PenLine,
  RefreshCw,
  Reply,
  WifiOff,
  X,
} from "lucide";

import { formatUpcomingTimestamp } from "../../lib/time.ts";
import { Button, InlineButton, LucideIcon, Spinner, Tooltip } from "../../ui/index.ts";
import { MarkClippedNotice } from "./noticeOverflow.ts";
import { CODEX_CLI_SWITCH } from "../settings/codexCliSwitchCopy.ts";
import type {
  CodexCliNoticeTarget,
  ComposerEnvironmentNotices,
  LimitRecoveryNotice,
  ProjectCloneNotice,
  ProviderStatusNotice,
} from "../../domain/composer/composerSchemas.ts";
import { RUNTIME_MODE_CONFIG } from "../../domain/composer/composerLogic.ts";
import { ComposerMessage, type ComposerProps, type ComposerView } from "./composerState.ts";
import { type UsageLimitsBanner, usageLimitsBannerItem } from "./ComposerUsageLimits.ts";
import { AutoBalanceUpdateBanner } from "./AutoBalanceUpdateBanner.ts";
import { ServerUpdateAction, ServerUpdateErrorText } from "../settings/connections/ServerUpdate.ts";
import type { BannerMachine } from "../../domain/updates/versionSkew.ts";

type H = Html.H<ComposerMessage>;

export type ComposerBannerVariant = "default" | "error" | "info" | "success" | "warning";

/** The machine's notices come first, then what needs you; rows never trade places. */
export type ComposerBannerGroup = "environment" | "attention";

export interface BannerCardItem<Msg, R = never> {
  readonly id: string;
  readonly variant: ComposerBannerVariant;
  readonly group?: ComposerBannerGroup;
  readonly icon: View.Content<Msg>;
  readonly title: string | View.Content<Msg, R>;
  readonly description?: string | View.Content<Msg> | null;
  /** Makes the description a button, as apps/web's reply banner links to the quoted response. */
  readonly descriptionPress?: Msg;
  readonly actions?: View.Children<Msg, R>;
  readonly dismiss?: { readonly label: string; readonly message: Msg };
  /** apps/web's banner children: content under the row, such as the usage limits' windows. */
  readonly body?: View.Content<Msg>;
}

export interface ComposerBannerItem<R = never> extends BannerCardItem<ComposerMessage, R> {
  /** A card a component draws itself, with its own state, in place of this item's fields. */
  readonly card?: View.Content<ComposerMessage, R>;
}

const GROUPS: ReadonlyArray<ComposerBannerGroup> = ["environment", "attention"];

// apps/web's ComposerBanner.Surface, Root (comfortable density, fill width) and Attachment.
const SURFACE_COLORS =
  "[--chat-composer-attached-surface:var(--chat-composer-glass-surface,var(--card))] dark:[--chat-composer-attached-surface:var(--chat-composer-glass-surface,var(--surface-raised))] [html[data-theme-id]_&]:[--chat-composer-attached-surface:var(--app-theme-surface-raised)]";

const NEUTRAL_OUTLINE =
  "[--chat-composer-attached-tint:transparent] [--chat-composer-attached-outline:var(--chat-composer-outline,color-mix(in_srgb,var(--contrast-foreground)_8%,transparent))] dark:[--chat-composer-attached-outline:var(--chat-composer-outline,color-mix(in_srgb,var(--color-white)_5%,transparent))] [html[data-theme-id]_&]:[--chat-composer-attached-outline:var(--chat-composer-outline,var(--app-theme-toolbar-border))] dark:[html[data-theme-id]:not([data-theme-id=t3-chat])_&]:[--chat-composer-attached-outline:var(--chat-composer-outline,color-mix(in_srgb,var(--app-theme-input)_30%,var(--background)))] dark:[html[data-theme-id=t3-chat]_&]:[--chat-composer-attached-outline:#241e28]";

const VARIANT_COLORS: Record<ComposerBannerVariant, string> = {
  default: NEUTRAL_OUTLINE,
  error:
    "[--chat-composer-attached-outline:color-mix(in_srgb,var(--error)_32%,transparent)] [--chat-composer-attached-tint:color-mix(in_srgb,var(--error)_8%,transparent)]",
  info: NEUTRAL_OUTLINE,
  success: NEUTRAL_OUTLINE,
  warning:
    "[--chat-composer-attached-outline:color-mix(in_srgb,var(--warning)_28%,transparent)] [--chat-composer-attached-tint:color-mix(in_srgb,var(--warning)_8%,transparent)]",
};

const ROOT = [
  SURFACE_COLORS,
  "relative isolate border-0 bg-transparent shadow-none",
  // Bleed the mask 1px past the seam to cover Chromium's fractional-pixel backdrop loss.
  "[--chat-composer-attachment-overlap:calc(1rem+1px)] before:rounded-t-2xl before:mask-t-from-transparent before:mask-t-from-4 before:mask-t-to-black before:mask-t-to-4",
  "before:pointer-events-none before:absolute before:inset-0 before:-z-1 before:border before:border-(--chat-composer-attached-outline)",
  "before:bg-(--chat-composer-attached-surface)/(--glass-opacity) before:bg-linear-to-b before:from-(--chat-composer-attached-tint) before:to-(--chat-composer-attached-tint) before:glass-backdrop",
  "before:shadow-composer dark:before:shadow-composer-dark",
  "dark:supports-[(backdrop-filter:blur(1px))_or_(-webkit-backdrop-filter:blur(1px))]:before:bg-composer-seam-above",
  "not-supports-[((backdrop-filter:blur(1px))_or_(-webkit-backdrop-filter:blur(1px)))]:before:bg-(--chat-composer-attached-surface)",
  "min-w-0 px-1 py-(--composer-banner-padding-block) after:block after:h-(--chat-composer-attachment-overlap) text-xs/4 [--composer-banner-corner-top:var(--radius-xl)] [--composer-banner-icon-column:--spacing(7)] sm:[--composer-banner-icon-column:--spacing(6)] @container",
  // A corner button nests inside the banner's radius; joined cards have a square top.
  "[&>[data-composer-banner-row]:first-child>[data-slot=composer-banner-actions]>[data-slot=button]:last-child]:rounded-se-(--composer-banner-corner-top) [&>[data-composer-banner-row]:first-child>[data-slot=composer-banner-actions]>:last-child>[data-slot=button]:last-of-type]:rounded-se-(--composer-banner-corner-top)",
].join(" ");

/** apps/web's ComposerBanner.Root: `default` density for a question, `comfortable` for notices. */
export const bannerRootClass = (
  variant: ComposerBannerVariant,
  density: "default" | "comfortable",
) =>
  [
    ROOT,
    VARIANT_COLORS[variant],
    density === "comfortable"
      ? "[--composer-banner-padding-block:--spacing(1.25)]"
      : "[--composer-banner-padding-block:--spacing(1)]",
  ].join(" ");

const ATTACHMENT =
  "mx-auto -mb-[calc(1rem+1px)] w-[calc(100%-2*var(--chat-composer-drawer-inset))] [&:has(+[data-slot=composer-banner-attachment])]:[--chat-composer-attached-seam:transparent] [&+[data-slot=composer-banner-attachment]_[data-composer-banner-surface=attached]]:before:rounded-none [&+[data-slot=composer-banner-attachment]_[data-composer-banner-surface=attached]]:before:border-t-0 [&+[data-slot=composer-banner-attachment]_[data-composer-banner-surface=attached]]:[--composer-banner-corner-top:var(--control-radius)]";

const DOCK = `${ATTACHMENT} flex items-end gap-1 not-has-data-[composer-banner-surface=attached]:hidden`;

const COLUMN =
  "flex min-w-0 flex-1 flex-col empty:hidden [&>[data-slot=composer-banner-attachment]]:w-full [&>[data-slot=composer-banner-attachment]:last-child]:mb-0";

const FADE_IN =
  "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none";

const ROW =
  "group/banner-row min-h-(--composer-banner-icon-column) w-full min-w-0 grid-cols-[var(--composer-banner-icon-column)_minmax(0,1fr)_auto] items-center gap-x-1 text-start not-has-[>[data-slot=composer-banner-actions]]:grid-cols-[var(--composer-banner-icon-column)_minmax(0,1fr)] flex flex-wrap *:data-[slot=composer-banner-content]:max-w-[calc(100%-var(--composer-banner-icon-column)-var(--spacing))] *:data-[slot=composer-banner-content]:grow";

const ICON =
  "col-start-1 row-start-1 flex w-(--composer-banner-icon-column) min-w-0 flex-none items-center justify-center text-muted-foreground [&>svg]:size-3 h-(--composer-banner-icon-column) self-start";

const CONTENT =
  "col-start-2 row-start-1 flex min-w-0 gap-1 *:data-[slot=composer-banner-separator]:mx-0 group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:col-[1/3] group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:ps-2 sm:group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:ps-1.5 group-not-has-[>[data-slot=composer-banner-icon],>[data-slot=composer-banner-actions]]/banner-row:pe-2 sm:group-not-has-[>[data-slot=composer-banner-icon],>[data-slot=composer-banner-actions]]/banner-row:pe-1.5 items-baseline whitespace-nowrap";

const ACTIONS =
  "col-start-3 row-start-1 flex flex-wrap items-center justify-end gap-1 group-data-[composer-banner-layout=wrap-actions]/banner-row:ms-auto min-w-14 sm:min-w-12";

/**
 * apps/web NoticeText: notice text that, once clipped, offers a details button whose popup shows
 * it in full. `full` is null for content the popup can't carry.
 */
const noticeText = <Msg, R>(
  h: Html.H<Msg>,
  key: string,
  text: View.Content<Msg, R>,
  full: string | View.Content<Msg> | null,
  detailsLabel: string,
) =>
  h.span
    .class("group/notice-text contents")
    .onMount(MarkClippedNotice({}))
    .children(
      text,
      full !== null &&
        h.span.class("hidden group-data-clipped/notice-text:contents").children(
          Tooltip.Trigger(h, {
            key,
            label: full,
            side: "top",
            popupClass: "max-w-[min(30rem,calc(100vw-2rem))] whitespace-normal wrap-anywhere",
            render: (trigger) =>
              Button(h, {
                size: "icon-xs",
                variant: "ghost-muted",
                element: trigger(h.button),
              })
                .attr("aria-label", detailsLabel)
                .attr("data-notice-details", "")
                .class("flex-none self-center")
                .children(LucideIcon(h, Info, { size: 14 })),
          }),
        ),
    );

export const NoticeCard = <Msg, R = never>(h: Html.H<Msg>, item: BannerCardItem<Msg, R>, m: M) => {
  const hasActions = (item.actions ?? []).some(Boolean) || item.dismiss !== undefined;
  return h.div
    .attr("data-slot", "composer-banner")
    .attr("data-composer-banner-surface", "attached")
    .attr("data-composer-banner-width", "fill")
    .attr("data-variant", item.variant)
    .attr("data-chat-composer-collapsed-controls", "true")
    .attr("role", item.variant === "error" || item.variant === "warning" ? "alert" : undefined)
    .class(bannerRootClass(item.variant, "comfortable"))
    .children(
      h.div
        .attr("data-composer-banner-row", "true")
        .attr("data-composer-banner-layout", "wrap-actions")
        .class(ROW)
        .children(
          h.span
            .attr("aria-hidden", "true")
            .attr("data-slot", "composer-banner-icon")
            .class(ICON)
            .children(item.icon),
          h.span
            .attr("data-slot", "composer-banner-content")
            .class(CONTENT)
            .children(
              noticeText(
                h,
                `${item.id}:title`,
                h.span
                  .class("min-w-0 truncate font-medium leading-7 sm:leading-6")
                  .children(item.title),
                typeof item.title === "string" ? item.title : null,
                typeof item.title === "string"
                  ? m(msg`Show full title: ${{ title: item.title }}`)
                  : m(msg("Show title details")),
              ),
              item.description &&
                noticeText(
                  h,
                  `${item.id}:description`,
                  item.descriptionPress === undefined
                    ? h.span
                        .class(
                          "w-0 min-w-0 grow truncate text-muted-foreground @max-[400px]:sr-only",
                        )
                        .children(item.description)
                    : h.button
                        .attr("type", "button")
                        .on("click", item.descriptionPress)
                        .class(
                          "w-0 min-w-0 grow cursor-pointer truncate text-start text-muted-foreground hover:text-foreground @max-[400px]:sr-only",
                        )
                        .children(item.description),
                  item.description,
                  typeof item.title === "string"
                    ? m(msg`Show details: ${{ title: item.title }}`)
                    : m(msg("Show notice details")),
                ),
            ),
          hasActions &&
            h.span
              .attr("data-slot", "composer-banner-actions")
              .class(ACTIONS)
              .children(
                ...(item.actions ?? []),
                item.dismiss &&
                  Button(h, { size: "icon-xs", variant: "ghost", onPress: item.dismiss.message })
                    .attr("aria-label", item.dismiss.label)
                    .children(LucideIcon(h, X, { size: 14 }).attr("class", "size-3.5")),
              ),
        ),
      item.body !== undefined &&
        h.div.class("grid gap-px [&_[data-composer-banner-row]]:min-h-5").children(item.body),
    );
};

/** One card's place in the stack, where consecutive cards join edge to edge. */
export const BannerAttachment = <Msg, R = never>(
  h: Html.H<Msg>,
  key: string,
  card: View.Content<Msg, R>,
) =>
  h.div
    .key(key)
    .attr("data-slot", "composer-banner-attachment")
    .attr("data-composer-banner-stack", "true")
    .class(ATTACHMENT, FADE_IN)
    .children(card);

/**
 * apps/web's ComposerBannerStack in its Dock: each notice is its own attached card, consecutive
 * cards join edge to edge, and the last tucks under the composer surface below it.
 */
export const ComposerBannerStack = <R = never, RC = never, P = never>(
  h: H,
  m: M,
  items: ReadonlyArray<ComposerBannerItem<RC>>,
  /** apps/web's top drawer, such as an open question: the last card, against the composer. */
  drawer: View.Content<ComposerMessage, R> | null = null,
  /** apps/web's shoulder tab beside the cards, such as the stash badge. */
  shoulder: View.Content<ComposerMessage> | null = null,
  /** apps/web's ReadAloudBar, after the notices; it draws nothing while nothing is read. */
  player: View.Content<ComposerMessage, P> | null = null,
) => {
  if (items.length === 0 && !drawer && !shoulder && !player) return null;
  const ordered = GROUPS.flatMap((group) =>
    items.filter((item) => (item.group ?? "attention") === group),
  );
  return h.div
    .attr("data-slot", "composer-banner-attachment")
    .class(DOCK)
    .children(
      h.div.class(COLUMN).children(
        ordered.map((item) =>
          item.card === undefined
            ? BannerAttachment(h, item.id, NoticeCard(h, item, m))
            : BannerAttachment(h, item.id, item.card),
        ),
        player !== null &&
          h.div
            .key("read-aloud")
            .attr("data-slot", "composer-banner-attachment")
            .class(ATTACHMENT, FADE_IN, "not-has-data-[composer-banner-surface=attached]:hidden")
            .children(player),
        drawer !== null &&
          h.div
            .key("drawer")
            .attr("data-slot", "composer-banner-attachment")
            .class(ATTACHMENT)
            .children(drawer),
      ),
      shoulder,
    );
};

/**
 * apps/web's ComposerStashBadge: a shoulder tab at the dock's end naming the stash and its count,
 * which opens the stash over the prompt.
 */
export const StashBadge = (
  h: H,
  options: {
    readonly m: M;
    readonly count: number;
    readonly open: boolean;
    /** Bumped per stash; each new key replays the pulse. 0 means never pulsed. */
    readonly pulseKey: number;
  },
) =>
  options.count === 0
    ? null
    : h.div
        .key("stash-badge")
        .attr("data-slot", "composer-banner")
        .attr("data-composer-banner-surface", "attached")
        .attr("data-composer-banner-width", "content")
        .attr("data-composer-shoulder-tab", "")
        .attr("data-variant", "default")
        .class(bannerRootClass("default", "comfortable"), "ml-auto w-fit shrink-0")
        .children(
          h.button
            .attr("type", "button")
            .attr("data-composer-banner-row", "true")
            .attr("data-prompt-stash-badge", "true")
            .attr(
              "aria-label",
              options.m(msg`Stashed prompts: ${{ count: options.count }}. Open stash.`),
            )
            .attr("aria-expanded", options.open ? "true" : "false")
            .class(
              ROW,
              "transition-colors duration-200",
              options.open
                ? "pointer-events-none text-foreground"
                : "cursor-pointer text-muted-foreground hover:text-foreground",
              // The button keeps its identity (focus, hover) across stashes. Swapping between two
              // identical keyframes restarts the row's animation instead.
              options.pulseKey > 0 &&
                (options.pulseKey % 2 === 0
                  ? "animate-stash-pulse-row-alt"
                  : "animate-stash-pulse-row"),
            )
            .on("click", ComposerMessage.ToggledStash())
            .children(
              h.span
                .attr("aria-hidden", "true")
                .attr("data-slot", "composer-banner-icon")
                .class(ICON)
                .children(LucideIcon(h, Bookmark, { size: 12 })),
              h.span
                .attr("data-slot", "composer-banner-content")
                .class(CONTENT)
                .children(
                  options.m(msg({ context: "noun, saved prompts set aside for later" })`Stash`),
                ),
              h.span
                .attr("data-slot", "composer-banner-actions")
                .class(ACTIONS)
                .children(
                  h.span
                    // A new key per stash remounts the count, restarting its CSS pulse.
                    .key(`stash-count:${options.pulseKey}`)
                    .class(
                      "inline-flex min-w-(--composer-banner-icon-column,1em) flex-none justify-center font-medium text-muted-foreground tabular-nums",
                      options.pulseKey > 0 &&
                        "animate-stash-pulse-count transition-[opacity,translate] duration-180 ease-out starting:translate-y-0.5 starting:opacity-0 motion-reduce:transition-none",
                    )
                    .children(String(options.count)),
                ),
            ),
        );

/** apps/web's ghost `xs` banner action. */
export const BannerAction = (h: H, label: string, onPress: ComposerMessage) =>
  Button(h, { size: "xs", variant: "ghost", onPress }).children(label);

const UPDATE_STAGE_LABELS = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
} as const;

/** Names one failed update, so dismissing it does not hide a later failure. */
export const serverUpdateKey = (
  update: NonNullable<ComposerEnvironmentNotices["serverUpdate"]>,
): string => `${update.targetVersion}:${update.stage}:${update.message ?? ""}`;

const isReconnecting = (phase: string) => phase === "connecting" || phase === "reconnecting";

/** Whether a reconnect still sits in apps/web's grace period, which hides its banner. */
export const awaitingReconnectGrace = (model: ComposerView): EnvironmentId | null => {
  const connection = model.notices.connection;
  return connection !== null &&
    isReconnecting(connection.phase) &&
    model.reconnectGraceFor !== connection.environmentId
    ? connection.environmentId
    : null;
};

/** apps/web's limitRecoveryScheduleState and RecoveryActions state, with deadlines the composer saw pass. */
export const limitRecoveryView = (
  notice: LimitRecoveryNotice,
  passedDeadlines: ReadonlyArray<string>,
) => {
  const { runId, resetAt, recovery, snoozedUntil } = notice;
  // The server refuses recovery changes while a request is pending.
  const canSchedule =
    !notice.settled &&
    !notice.requestPending &&
    resetAt !== null &&
    Date.parse(resetAt) > Date.parse(notice.stoppedAt);
  const scheduled =
    recovery !== null &&
    recovery.runId === runId &&
    recovery.resetAt === resetAt &&
    recovery.autoResume;
  const resumes = canSchedule && scheduled;
  const displayAt =
    resumes && resetAt && snoozedUntil && Date.parse(snoozedUntil) > Date.parse(resetAt)
      ? snoozedUntil
      : resetAt;
  const resetPassed = resetAt !== null && passedDeadlines.includes(resetAt);
  const displayPassed = displayAt !== null && passedDeadlines.includes(displayAt);
  // The server leaves snoozedUntil in place after the timer wakes the thread.
  const snoozed =
    limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil }) && !resetPassed;
  return { canSchedule, scheduled, resumes, displayAt, resetPassed, displayPassed, snoozed };
};

/** The recovery deadlines the banner's wording changes at. */
export const recoveryDeadlines = (
  model: Pick<ComposerView, "limitRecovery" | "passedRecoveryDeadlines">,
): ReadonlyArray<string> => {
  const notice = model.limitRecovery;
  if (notice === null) return [];
  const { displayAt } = limitRecoveryView(notice, model.passedRecoveryDeadlines);
  return [...new Set([notice.resetAt, displayAt])].filter(
    (at): at is string => at !== null && !model.passedRecoveryDeadlines.includes(at),
  );
};

/** apps/web's projectCloneSendBlockReason, left marked for the view's locale. */
export const projectCloneSendBlockReason = (clone: ProjectCloneNotice | null): string | null =>
  clone === null || clone.phase === "done"
    ? null
    : clone.phase === "running"
      ? msg("Cloning repository")
      : msg("Repository not cloned");

/** apps/web's usageLimitRecoveryBannerItem. */
const limitRecoveryItem = (
  h: H,
  model: ComposerView,
  notice: LimitRecoveryNotice,
  m: M,
): ComposerBannerItem => {
  const view = limitRecoveryView(notice, model.passedRecoveryDeadlines);
  const workspaceLimit = notice.errorCode === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || notice.errorCode === CHATGPT_USAGE_LIMIT_CODE;
  const resumesUpcoming = view.resumes && !view.displayPassed;
  const shownAt = resumesUpcoming ? view.displayAt : notice.resetAt;
  const time =
    shownAt === null
      ? null
      : formatUpcomingTimestamp(shownAt, model.settings.timestampFormat, undefined, undefined, m);
  const resetDescription =
    notice.isRetry === true && view.displayPassed
      ? m(msg("Waiting to retry"))
      : time !== null
        ? resumesUpcoming
          ? m(msg`Resumes ${{ time }}`)
          : view.resetPassed
            ? m(msg`Reset ${{ time }}`)
            : m(msg`Resets ${{ time }}`)
        : m(msg("Reset time unavailable; retry manually"));
  const pendingAction = model.recoveryPending;
  const pending = pendingAction !== null;
  // A workspace limit's description names the limit, so a retry's wait sits with the actions.
  const retryNote =
    workspaceLimit && notice.isRetry === true && view.resumes
      ? [h.span.class("text-muted-foreground").children(resetDescription)]
      : [];
  const actions = view.canSchedule
    ? [
        ...retryNote,
        InlineButton(h, {
          touchTarget: "padded",
          disabled: pending,
          onPress: ComposerMessage.PressedRecoveryAction({ action: "resume" }),
        }).children(
          pendingAction === "resume"
            ? m(msg("Saving..."))
            : view.scheduled
              ? m(msg("Cancel auto-resume"))
              : view.resetPassed
                ? m(msg("Resume now"))
                : m(msg("Resume at reset")),
        ),
        InlineButton(h, {
          touchTarget: "padded",
          disabled: pending || (!view.snoozed && view.resetPassed),
          onPress: ComposerMessage.PressedRecoveryAction({ action: "snooze" }),
        }).children(
          pendingAction === "snooze"
            ? m(msg("Saving..."))
            : view.snoozed
              ? m(msg("Wake now"))
              : m(msg("Snooze until reset")),
        ),
      ]
    : [];
  return {
    id: `usage-limit-recovery:${notice.runId}`,
    variant: "warning",
    group: "environment",
    icon: LucideIcon(h, Gauge, { size: 12 }),
    title: chatGptLimit ? m(msg("ChatGPT usage limit reached")) : m(msg("Usage limit reached")),
    description: workspaceLimit
      ? m(msg("You've reached your workspace's limit for using your ChatGPT plan in other apps."))
      : resetDescription,
    actions,
  };
};

/** apps/web's ProviderStatusBanner as a composer banner. */
const providerStatusItem = (
  h: H,
  model: ComposerView,
  notice: ProviderStatusNotice,
  m: M,
): ComposerBannerItem => {
  const provider = notice.providerName;
  const version = notice.version;
  if (notice.welcomeSetup !== null) {
    const computer = notice.computer ?? m(msg("this computer"));
    return {
      id: `provider-status:${notice.key}`,
      variant: "info",
      icon: LucideIcon(h, Info, { size: 12 }),
      title:
        notice.welcomeSetup === "install"
          ? m(msg`${{ provider }} is not set up on ${{ computer }}`)
          : m(msg`${{ provider }} is not signed in on ${{ computer }}`),
      description:
        notice.welcomeSetup === "install"
          ? m(msg("Install it and sign in. It takes about a minute."))
          : m(msg("Sign in to use it here.")),
      actions: [
        BannerAction(h, m(msg`Set up ${{ provider }}`), ComposerMessage.PressedSetUpProvider()),
      ],
      dismiss: {
        label: m(msg`Dismiss ${{ provider }} setup`),
        message: ComposerMessage.DismissedProviderStatus({ key: notice.key }),
      },
    };
  }
  return {
    id: `provider-status:${notice.key}`,
    variant: notice.variant,
    icon: LucideIcon(h, Info, { size: 12 }),
    title:
      notice.kind === "unauthenticated"
        ? m(msg`${{ provider }} is unauthenticated`)
        : notice.kind === "broken"
          ? m(msg`${{ provider }} ${{ version }} is known to be broken`)
          : notice.kind === "unsupported"
            ? m(msg`${{ provider }} ${{ version }} is unsupported`)
            : m(msg`${{ provider }} provider status`),
    description: m(notice.message),
    actions: [
      notice.hasSetup &&
        BannerAction(
          h,
          m(msg("Open provider setup")),
          ComposerMessage.PressedOpenProviderSetup({ instanceId: notice.instanceId }),
        ),
      Button(h, {
        size: "xs",
        variant: "ghost",
        disabled: model.providerRefreshing,
        onPress: ComposerMessage.PressedRefreshProviderStatus(),
      })
        .attr("aria-label", m(msg`Refresh ${{ provider }} provider status`))
        .children(
          LucideIcon(h, RefreshCw, { size: 12 }),
          model.providerRefreshing ? m(msg("Refreshing...")) : m(msg("Refresh")),
        ),
    ],
    dismiss: {
      label:
        notice.status === "error"
          ? m(msg`Dismiss ${{ provider }} provider error`)
          : notice.status === "warning"
            ? m(msg`Dismiss ${{ provider }} provider warning`)
            : notice.status === "ready"
              ? m(msg`Dismiss ${{ provider }} provider ready`)
              : m(msg`Dismiss ${{ provider }} provider disabled`),
      message: ComposerMessage.DismissedProviderStatus({ key: notice.key }),
    },
  };
};

/** apps/web's useProjectCloneBanner, without the file-copy row. */
const projectCloneItem = (h: H, clone: ProjectCloneNotice, m: M): ComposerBannerItem => {
  const name = projectCloneDisplayName(clone);
  if (clone.phase === "running") {
    return {
      id: `project-clone:${clone.projectId}`,
      variant: "info",
      icon: LucideIcon(h, Download, { size: 12 }),
      title: m(msg`Cloning ${{ name }}`),
      description: projectCloneProgressSummary(clone, m),
      actions: [
        BannerAction(
          h,
          m(msg("Cancel")),
          ComposerMessage.PressedProjectCloneAction({ action: "cancel" }),
        ),
      ],
    };
  }
  const cancelled = clone.phase === "cancelled";
  return {
    id: `project-clone:${clone.projectId}`,
    variant: cancelled ? "warning" : "error",
    icon: LucideIcon(h, Download, { size: 12 }),
    title: cancelled ? m(msg`Cancelled cloning ${{ name }}`) : m(msg`Failed to clone ${{ name }}`),
    description: cancelled ? m(msg("Retry to bring in the repository.")) : clone.error,
    actions: [
      BannerAction(
        h,
        m(msg("Remove project")),
        ComposerMessage.PressedProjectCloneAction({ action: "remove" }),
      ),
      BannerAction(
        h,
        m(msg({ context: "verb, retries the clone" })`Retry`),
        ComposerMessage.PressedProjectCloneAction({ action: "retry" }),
      ),
    ],
  };
};

type Defined<T> = Exclude<T, null | undefined>;

/** apps/web's modelFallbackBannerItem. */
const modelFallbackItem = (
  h: H,
  model: ComposerView,
  fallback: Defined<ComposerProps["modelFallback"]>,
  m: M,
): ComposerBannerItem => {
  const provider = fallback.defaultProviderName;
  return {
    id: "fallback-model",
    variant: "info",
    icon: LucideIcon(h, Gauge, { size: 12 }),
    title: m(msg`Using ${{ model: fallback.fallbackModelName }}`),
    description:
      fallback.resetsAt === null
        ? m(msg`${{ provider }} is out of usage`)
        : m(
            msg`${{ provider }} is out of usage · resets ${{
              time: formatUpcomingTimestamp(
                fallback.resetsAt,
                model.settings.timestampFormat,
                undefined,
                undefined,
                m,
              ),
            }}`,
          ),
    actions: [
      BannerAction(
        h,
        m(msg`Use ${{ model: fallback.defaultModelName }}`),
        ComposerMessage.PressedUseDefaultModel(),
      ),
    ],
    dismiss: {
      label: m(msg("Dismiss fallback model notice")),
      message: ComposerMessage.DismissedModelFallback({ key: fallback.key }),
    },
  };
};

/** apps/web's branchMismatchBannerItem, without the branch name's tooltip. */
const branchMismatchItem = (
  h: H,
  mismatch: Defined<ComposerProps["branchMismatch"]>,
  m: M,
): ComposerBannerItem => ({
  id: `branch-mismatch:${mismatch.key}`,
  variant: "info",
  icon: LucideIcon(h, GitBranch, { size: 12 }),
  title: m(msg`Branch changed from ${{ branch: mismatch.threadBranch }}`),
  actions: [
    Button(h, {
      size: "xs",
      variant: "ghost",
      disabled: mismatch.restoreDisabled,
      onPress: ComposerMessage.PressedRestoreBranch(),
    }).children(mismatch.restoring ? m(msg("Restoring...")) : m(msg("Restore branch"))),
  ],
  dismiss: {
    label: m(msg("Dismiss branch change notice")),
    message: ComposerMessage.DismissedBranchMismatch({ key: mismatch.key }),
  },
});

/** apps/web's useThreadHandoffBannerItem. */
const handoffItem = (
  h: H,
  handoff: Defined<ComposerProps["handoff"]>,
  m: M,
): ComposerBannerItem => {
  const machine = handoff.machine;
  const icon = LucideIcon(h, MonitorUp, { size: 12 });
  const id = `thread-handoff:${handoff.handoffId}:${handoff.state}`;
  const action = (label: string, action: "cancel" | "adopt" | "open" | "retry", disabled = false) =>
    Button(h, {
      size: "xs",
      variant: "ghost",
      disabled,
      onPress: ComposerMessage.PressedHandoffAction({ action }),
    }).children(label);
  switch (handoff.state) {
    case "adopt":
      return {
        id,
        variant: "info",
        icon,
        title: m(msg("This thread was moved here over a limited link")),
        description: m(
          msg`Its agent can change only what ${{ origin: handoff.origin }} started here and cannot use this machine's links, until you make it a normal thread.`,
        ),
        ...(handoff.canAdopt
          ? { actions: [action(m(msg("Make it a normal thread")), "adopt", handoff.busy)] }
          : {}),
      };
    case "pending":
      return {
        id,
        variant: "info",
        icon,
        title: m(msg`Moving to ${{ machine }} when this turn ends`),
        description: m(msg("Sending a message keeps it here instead.")),
        actions: [action(m(msg("Keep it here")), "cancel", handoff.busy || !handoff.canMove)],
      };
    case "departing":
      return { id, variant: "info", icon, title: m(msg`Moving to ${{ machine }}…`) };
    case "departed":
      return {
        id,
        variant: "info",
        icon,
        title: m(msg`This thread continues on ${{ machine }}`),
        description: m(msg("This copy is read-only.")),
        actions: [
          Button(h, {
            size: "xs",
            variant: "ghost",
            onPress: ComposerMessage.PressedHandoffAction({ action: "open" }),
          }).children(m(msg`Open on ${{ machine }}`), LucideIcon(h, ArrowUpRight, { size: 14 })),
        ],
      };
    case "failed":
      return {
        id,
        variant: "error",
        icon: LucideIcon(h, TriangleAlert, { size: 12 }),
        title: m(msg`Could not move to ${{ machine }}`),
        description: handoff.error,
        ...(handoff.canMove ? { actions: [action(m(msg("Try again")), "retry")] } : {}),
        dismiss: {
          label: m(msg("Dismiss")),
          message: ComposerMessage.DismissedHandoff({ handoffId: handoff.handoffId }),
        },
      };
  }
};

/** apps/web's feedbackBannerItem: a Codex `/feedback` upload, sent, or failed. */
const feedbackItem = (
  h: H,
  submission: CodexFeedbackSubmission,
  m: M,
): ComposerBannerItem | null => {
  const notice = codexFeedbackNotice(submission, m);
  if (notice === null) return null;
  return {
    id: `feedback:${submission.id}`,
    variant:
      submission.status === "failed" ? "error" : submission.status === "sent" ? "success" : "info",
    icon: LucideIcon(h, MessageSquare, { size: 12 }),
    title: notice.title,
    description: notice.description ?? null,
    ...(submission.status === "sent"
      ? {
          actions: [
            BannerAction(
              h,
              m(msg("Copy ID")),
              ComposerMessage.PressedCopyFeedbackId({ feedbackId: submission.feedbackId }),
            ),
          ],
        }
      : {}),
    ...(submission.status === "uploading"
      ? {}
      : {
          dismiss: {
            label: m(msg("Dismiss feedback notice")),
            message: ComposerMessage.DismissedFeedback({ id: submission.id }),
          },
        }),
  };
};

/** apps/web's useCodexCliNotice: a ChatGPT connection points to its provider's page to switch. */
const codexCliItem = (h: H, notice: CodexCliNoticeTarget, m: M): ComposerBannerItem => ({
  id: `codex-cli-switch:${notice.environmentId}:${notice.instanceId}`,
  variant: "warning",
  icon: LucideIcon(h, TriangleAlert, { size: 12 }),
  title: m(CODEX_CLI_SWITCH.title),
  description: m(CODEX_CLI_SWITCH.body),
  actions: [
    BannerAction(
      h,
      m(CODEX_CLI_SWITCH.action),
      ComposerMessage.PressedOpenProviderSetup({ instanceId: notice.instanceId }),
    ),
  ],
  dismiss: {
    label: m(CODEX_CLI_SWITCH.dismiss),
    message: ComposerMessage.DismissedCodexCliNotice(),
  },
});

/** apps/web's heldComposerSendBannerItem: a send waiting for its images. */
const heldSendItem = (h: H, model: ComposerView, m: M): ComposerBannerItem => {
  const preparing = model.pending.filter(
    (entry) => entry.type === "image" && entry.status === "uploading",
  ).length;
  return {
    id: "held-composer-send",
    variant: "info",
    icon: Spinner(h, { size: 12, resolve: m }).attr("aria-hidden", "true"),
    title:
      preparing > 0
        ? m(
            msg`${plural(
              { count: preparing },
              {
                one: "Sending once image is ready",
                other: part`Sending once ${{ count: preparing }} images are ready`,
              },
            )}`,
          )
        : m(msg("Sending message")),
    description: m(msg("Edit or press Esc to cancel")),
    actions: [BannerAction(h, m(msg("Cancel")), ComposerMessage.CancelledHeldSend())],
  };
};

/**
 * apps/web's system and composer banners this composer can know about: the environment going
 * offline or reconnecting, a running or failed server update, and an armed fresh session.
 */
export const composerBannerItems = (
  h: H,
  input: {
    readonly model: ComposerView;
    /** Provider status keys dismissed this session, from `DismissedProviderStatuses`. */
    readonly dismissedProviderStatus: ReadonlyArray<string>;
    /** apps/web's useCodexCliNotice, null once this device dismissed it. */
    readonly codexCliNotice: CodexCliNoticeTarget | null;
    /** The server update banner only shows on a started thread, as in apps/web. */
    readonly onThread: boolean;
    /** A disconnect is on its way, so its action is disabled. */
    readonly disconnecting: boolean;
    readonly extensionStatuses: ReadonlyArray<string>;
    /** apps/web's auto-balance update notice's machines; empty hides it. */
    readonly autoBalanceUpdates: ReadonlyArray<BannerMachine>;
    /** Its Update all still runs, so it stays to report the outcome. */
    readonly autoBalanceUpdatesRunning: boolean;
    /** apps/web's opened usage limits panel, with the report its server config gives. */
    readonly usageLimits: UsageLimitsBanner | null;
    /** This thread's Codex `/feedback` submissions, which apps/web lists first. */
    readonly feedback: ReadonlyArray<CodexFeedbackSubmission>;
    readonly props: ComposerProps;
    readonly m: M;
  },
): ReadonlyArray<ComposerBannerItem<Component.Requirements<typeof AutoBalanceUpdateBanner>>> => {
  const { model, m, props } = input;
  const items: Array<ComposerBannerItem<Component.Requirements<typeof AutoBalanceUpdateBanner>>> =
    [];
  // apps/web lists it first, and holds it back while a limit recovery or an approval waits.
  const codexCli = input.codexCliNotice;
  if (codexCli !== null && model.limitRecovery === null && props.awaitsApproval !== true) {
    items.push(codexCliItem(h, codexCli, m));
  }
  for (const submission of input.feedback) {
    const item = feedbackItem(h, submission, m);
    if (item !== null) items.push(item);
  }
  const fallback = props.modelFallback ?? null;
  if (fallback !== null && model.dismissedFallback !== fallback.key) {
    items.push(modelFallbackItem(h, model, fallback, m));
  }
  const { connection, serverUpdate } = model.notices;
  const runtimeMode = model.runtimeModeOverride ?? props.runtimeMode;
  const denial =
    runtimeMode === undefined ? null : (props.runtimeModeDenials?.[runtimeMode] ?? null);
  if (denial !== null) {
    items.push({
      id: "managed-runtime-mode",
      variant: "warning",
      icon: LucideIcon(h, Building, { size: 12 }),
      title: denial.title,
      ...(denial.fallback === null
        ? {}
        : {
            actions: [
              BannerAction(
                h,
                m(msg`Switch to ${{ mode: m(RUNTIME_MODE_CONFIG[denial.fallback].label) }}`),
                ComposerMessage.PickedRuntimeMode({ runtimeMode: denial.fallback }),
              ),
            ],
          }),
    });
  }
  if (model.replacing !== null) {
    items.push({
      id: "replacing",
      variant: "info",
      icon: LucideIcon(h, PenLine, { size: 12 }),
      title: m(msg("Editing queued message")),
      description: m(msg("Send saves the change; the message keeps its place in the queue.")),
      dismiss: {
        label: m(msg("Cancel editing queued message")),
        message: ComposerMessage.CancelledReplacement(),
      },
    });
  }
  if (model.freshSession) {
    items.push({
      id: "fresh-session",
      variant: "info",
      icon: LucideIcon(h, Eraser, { size: 12 }),
      title: m(msg("Your next message starts a fresh session")),
      description: m(msg("The agent won't see earlier messages in this thread.")),
      dismiss: {
        label: m(msg("Keep the current session")),
        message: ComposerMessage.CancelledFreshSession(),
      },
    });
  }
  const updateRunning = serverUpdate?.status === "running";
  // apps/web offers it once the machine has stayed unreachable for a while.
  const disconnectAction =
    connection !== null &&
    connection.canDisconnect &&
    model.disconnectOfferedFor === connection.environmentId
      ? Button(h, {
          size: "xs",
          variant: "ghost",
          disabled: input.disconnecting,
          onPress: ComposerMessage.PressedDisconnectServer({
            environmentId: connection.environmentId,
          }),
        })
          .attr("title", m(msg("Hide this server's threads. Switch it on again in Environments.")))
          .children(m(msg("Disconnect server")))
      : null;
  if (connection !== null) {
    const reconnecting = isReconnecting(connection.phase);
    const suppressed =
      reconnecting &&
      !connection.awaitingApproval &&
      (updateRunning || model.reconnectGraceFor !== connection.environmentId);
    if (!suppressed) {
      const environment = connection.label;
      items.push({
        id: `environment-unavailable:${connection.environmentId}`,
        variant: connection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: LucideIcon(h, WifiOff, { size: 12 }),
        title: connection.awaitingApproval
          ? m(msg`${{ environment }} is waiting to approve this device`)
          : connection.signInMissing
            ? m(msg("T3 Connect sign-in did not load"))
            : reconnecting
              ? m(msg`${{ environment }} is reconnecting`)
              : m(msg`${{ environment }} is offline`),
        description: connection.awaitingApproval
          ? connection.error
          : connection.signInMissing
            ? m(msg`Reload to reconnect ${{ environment }}.`)
            : connection.headline === null
              ? null
              : m(connection.headline),
        // Actions are right-aligned, so the retry button stays last and stays mounted: Disconnect
        // appearing later or an attempt starting must never slide Disconnect under the cursor.
        actions: [
          disconnectAction,
          connection.signInMissing
            ? Button(h, {
                size: "xs",
                variant: "ghost",
                onPress: ComposerMessage.PressedReloadPage(),
              }).children(m(msg("Reload")))
            : Button(h, {
                size: "xs",
                variant: "ghost",
                disabled: connection.phase === "connecting",
                onPress: ComposerMessage.PressedRetryConnection({
                  environmentId: connection.environmentId,
                }),
              }).children(reconnecting ? m(msg("Retry now")) : m(msg("Reconnect"))),
        ],
      });
    }
  }
  // apps/web: while load balancing picks the machine, the auto-balance notice reports updates.
  if (
    input.onThread &&
    (props.autoBalanceUpdateEnvironments ?? []).length === 0 &&
    serverUpdate !== null &&
    !(
      serverUpdate.status === "failed" &&
      model.dismissedServerUpdate === serverUpdateKey(serverUpdate)
    )
  ) {
    const failed = serverUpdate.status === "failed";
    const environment = serverUpdate.serverName;
    items.push({
      id: "server-version",
      variant: failed ? "error" : "default",
      group: "environment",
      // Static on purpose: the title says an update is running, and spinners repaint every frame.
      icon: failed
        ? LucideIcon(h, CircleAlert, { size: 12 }).attr("class", "text-error")
        : LucideIcon(h, Download, { size: 12 }),
      title:
        environment !== null
          ? failed
            ? m(msg`Could not update ${{ environment }} server`)
            : m(msg`Updating ${{ environment }} server`)
          : failed
            ? m(msg("Could not update server"))
            : m(msg("Updating server")),
      description: failed
        ? ServerUpdateErrorText(h, m(serverUpdate.message ?? ""), m)
        : m(UPDATE_STAGE_LABELS[serverUpdate.stage]),
      ...(!failed
        ? { actions: [disconnectAction] }
        : serverUpdate.retry
          ? {
              actions: [
                ServerUpdateAction(h, {
                  key: "server-update-retry",
                  props: {
                    environmentId: props.environmentId,
                    label: environment ?? "",
                    serverLabel:
                      environment !== null
                        ? m(msg`${{ environment }} server`)
                        : m(msg({ context: "noun, the T3 Code server" })`server`),
                    appearance: "button",
                    retryLabel: m(msg({ context: "verb, retries the server update" })`Retry`),
                    variant: "ghost",
                  },
                }),
              ],
            }
          : {}),
      ...(failed
        ? {
            dismiss: {
              label: m(msg("Dismiss update notice")),
              message: ComposerMessage.DismissedServerUpdate({
                key: serverUpdateKey(serverUpdate),
              }),
            },
          }
        : {}),
    });
  }
  // apps/web adds its auto-balance update notice last among the machine's notices.
  if (
    (props.autoBalanceUpdateEnvironments ?? []).length > 0 &&
    (input.autoBalanceUpdates.length > 0 || input.autoBalanceUpdatesRunning)
  ) {
    items.push({
      id: "auto-balance-server-updates",
      variant: "default",
      group: "environment",
      icon: h.span,
      title: "",
      card: AutoBalanceUpdateBanner(h, {
        key: "auto-balance-server-updates",
        props: { machines: input.autoBalanceUpdates },
      }),
    });
  }
  if (model.limitRecovery !== null) items.push(limitRecoveryItem(h, model, model.limitRecovery, m));
  if (model.sendAfterUpload && model.uploading > 0) items.push(heldSendItem(h, model, m));
  if (input.extensionStatuses.length > 0) {
    items.push({
      id: "pi-extension-status",
      variant: "default",
      icon: h.span.children("▸"),
      title: `Pi · ${input.extensionStatuses.join(" · ")}`,
    });
  }
  if (input.usageLimits !== null) {
    items.push(usageLimitsBannerItem(h, m, input.usageLimits, model.settings));
  }
  if (model.projectClone !== null) items.push(projectCloneItem(h, model.projectClone, m));
  if (
    model.providerStatus !== null &&
    !input.dismissedProviderStatus.includes(model.providerStatus.key)
  ) {
    items.push(providerStatusItem(h, model, model.providerStatus, m));
  }
  const handoff = props.handoff ?? null;
  if (handoff !== null) items.push(handoffItem(h, handoff, m));
  const mismatch = props.branchMismatch ?? null;
  // apps/web: composer autofocus makes focus unreliable, so a draft with content reveals it.
  if (
    mismatch !== null &&
    (mismatch.revealed === true || model.draft.trim().length > 0 || model.attachments.length > 0)
  ) {
    items.push(branchMismatchItem(h, mismatch, m));
  }
  // apps/web adds the reply after the thread's own notices.
  if (model.replyTo !== null) {
    const { subagents, citation } = model.replyTo;
    items.push({
      id: "reply-to",
      variant: "default",
      icon: LucideIcon(h, Reply, { size: 12 }),
      title: subagents
        ? m(msg`Replying to ${{ titles: subagents.map((subagent) => subagent.title).join(", ") }}`)
        : m(msg("Replying to")),
      description: assistantCitationLabel(citation),
      descriptionPress: ComposerMessage.PressedReplySource(),
      dismiss: { label: m(msg("Cancel reply")), message: ComposerMessage.CancelledReply() },
    });
  }
  return items;
};
