import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  ServerProviderUsageWindow,
  UsageLimitsReport,
} from "@t3tools/contracts/providerUsageLimits";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn, limitsNotice, resetCreditChoices } from "@t3tools/shared/usageLimitsCopy";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { Gauge, TrendingDown, TrendingUp } from "lucide";

import { formatUpcomingTimestamp } from "../../lib/time.ts";
import { Button, Dialog, LinkButton, LucideIcon, ScrollArea, Tooltip } from "../../ui/index.ts";
import type { ResetCreditChoiceView } from "../../domain/usage/usageModel.ts";
import { redactedPlaceholder } from "../settings/AgentsSourceControlLogic.ts";
import { driverColor } from "../usage/usagePresentation.ts";
import type { ComposerBannerItem } from "./ComposerBanner.ts";
import { ComposerMessage } from "./composerState.ts";

// apps/web's ComposerUsageLimits and the compact LimitWindows it shows from usage/UsageLimits.

type H = Html.H<ComposerMessage>;
type Account = UsageLimitsReport["accounts"][number];

export interface UsageLimitsBanner {
  readonly id: string;
  readonly report: UsageLimitsReport;
  /** Account labels the reader revealed; apps/web blurs an email until clicked. */
  readonly revealed: ReadonlyArray<string>;
  /** apps/web's canManageProviders: whether "Use" can spend a reset credit here. */
  readonly canRedeem: boolean;
  /** The reset being spent, while its redemption runs. */
  readonly redeeming: { readonly account: string; readonly key: string } | null;
  /** The last redemption's outcome, under the account it was for. */
  readonly creditStatus: { readonly account: string; readonly text: string } | null;
  readonly confirmingCredit: ResetCreditChoiceView | null;
}

const PACE: Record<LimitPace, { readonly label: string; readonly icon: typeof Gauge }> = {
  ahead: {
    label: msg("Ahead of pace: spending faster than the window elapses"),
    icon: TrendingUp,
  },
  on: { label: msg("On pace with the window"), icon: Gauge },
  under: {
    label: msg("Under pace: headroom left for the rest of the window"),
    icon: TrendingDown,
  },
};

const accountLabel = (account: Account): string => {
  if (!account.instanceId) return account.label;
  const driver = getProviderClient(account.driver)?.label ?? String(account.driver);
  const instance =
    account.displayName?.trim() ||
    (String(account.instanceId) !== String(account.driver) ? account.instanceId : "");
  return instance && instance.toLowerCase() !== driver.toLowerCase()
    ? `${driver} · ${instance}`
    : driver;
};

const AccountSummary = (h: H, m: M, account: Account, revealed: ReadonlyArray<string>) => {
  const label = accountLabel(account);
  const shown = revealed.includes(label);
  return h.span.class("contents").children(
    label.includes("@")
      ? Tooltip.Trigger(h, {
          key: `usage-account:${account.id}`,
          label: shown ? m(msg("Click to hide account")) : m(msg("Click to reveal account")),
          render: (trigger) =>
            trigger(h.button)
              .attr("type", "button")
              .attr("aria-label", m(msg("Toggle account label visibility")))
              .class(
                "min-w-0 max-w-full cursor-pointer truncate rounded-sm align-bottom font-sans text-xs leading-normal transition hover:text-foreground",
                shown ? "text-muted-foreground" : "select-none text-muted-foreground blur-xs",
              )
              .on("click", ComposerMessage.ToggledUsageLimitsAccount({ account: label }))
              .children(shown ? label : redactedPlaceholder(label)),
        })
      : label,
    account.plan ? ` · ${account.plan}` : null,
  );
};

const PaceIcon = (h: H, m: M, pace: LimitPace, key: string) =>
  Tooltip.Trigger(h, {
    key: `usage-pace:${key}`,
    label: m(PACE[pace].label),
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("tabindex", "-1")
        .attr("role", "img")
        .attr("aria-label", m(PACE[pace].label))
        .class("inline-flex cursor-default text-muted-foreground")
        .children(LucideIcon(h, PACE[pace].icon, { size: 14 })),
  });

/** How the client settings show a limit: its reset time's format, and used or left. */
interface UsageDisplay {
  readonly timestampFormat: TimestampFormat;
  readonly usageLimitsShowUsed: boolean;
}

/** The pace tick sits in a gap cut from the bar, clamped so it stays inside at 0% and 100%. */
const paceMark = (timeLeft: number | null) => {
  if (timeLeft === null) return null;
  const at = `clamp(3px, ${timeLeft}%, calc(100% - 3px))`;
  const [left, right] = [`calc(${at} - 3px)`, `calc(${at} + 3px)`];
  const [near, far] = ["-1px", "calc(100% + 1px)"];
  return {
    tick: `left:${at}`,
    gap: `clip-path:polygon(${near} ${near}, ${left} ${near}, ${left} ${far}, ${right} ${far}, ${right} ${near}, ${far} ${near}, ${far} ${far}, ${near} ${far})`,
  };
};

const WindowBar = (
  h: H,
  m: M,
  options: {
    readonly key: string;
    readonly color: string;
    readonly window: ServerProviderUsageWindow;
    readonly now: number;
    readonly display: UsageDisplay;
  },
) => {
  const { window, now } = options;
  const showUsed = options.display.usageLimitsShowUsed;
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const mark = paceMark(timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed));
  const resetsIn = formatResetsIn(window, now, m);
  const resetsAt = window.resetsAt
    ? formatUpcomingTimestamp(window.resetsAt, options.display.timestampFormat, now, undefined, m)
    : null;
  const label = window.label;
  const summary = showUsed
    ? timeLeft === null
      ? resetsIn
        ? m(msg`${{ label }}: ${{ used: displayed }}% used, ${{ resetsIn }}`)
        : m(msg`${{ label }}: ${{ used: displayed }}% used`)
      : resetsIn
        ? m(
            msg`${{ label }}: ${{ used: displayed }}% used, ${{ timeLeft }}% of the window left, ${{ resetsIn }}`,
          )
        : m(msg`${{ label }}: ${{ used: displayed }}% used, ${{ timeLeft }}% of the window left`)
    : timeLeft === null
      ? resetsIn
        ? m(msg`${{ label }}: ${{ remaining }}% left, ${{ resetsIn }}`)
        : m(msg`${{ label }}: ${{ remaining }}% left`)
      : resetsIn
        ? m(
            msg`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left, ${{ resetsIn }}`,
          )
        : m(msg`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left`);
  return Tooltip.Trigger(h, {
    key: `usage-bar:${options.key}`,
    label: h.div
      .class("flex flex-col gap-0.5")
      .children(
        h.span
          .class("text-foreground")
          .children(
            showUsed
              ? timeLeft !== null
                ? m(msg`${{ used: displayed }}% used · ${{ timeLeft }}% of the window left`)
                : m(msg`${{ used: displayed }}% used`)
              : timeLeft !== null
                ? m(msg`${{ remaining }}% left · ${{ timeLeft }}% of the window left`)
                : m(msg`${{ remaining }}% left`),
          ),
        timeLeft !== null &&
          h.span
            .class("text-muted-foreground")
            .children(m(msg("The line is where even spending would be."))),
        resetsAt &&
          h.span
            .class("text-muted-foreground")
            .children(
              resetsIn
                ? m(msg`Resets ${{ resetsAt }} · ${{ resetsIn }}`)
                : m(msg`Resets ${{ resetsAt }}`),
            ),
      ),
    // The kit's trigger takes only a <button>; as apps/web's bar it stays an image.
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("role", "img")
        .attr("aria-label", summary)
        .class(
          "relative h-6 cursor-default rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        )
        .children(
          h.div
            .class("absolute inset-0")
            .attr("style", mark?.gap)
            .children(
              h.div.class("absolute inset-x-0 inset-y-1.5 rounded-full bg-muted"),
              displayed > 0 &&
                h.div
                  .class("absolute inset-y-1.5 left-0 rounded-full")
                  .attr("style", `width:${displayed}%;background-color:${options.color}`),
            ),
          mark &&
            h.span
              .attr("aria-hidden", "true")
              .attr("style", mark.tick)
              .class("absolute inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"),
        ),
  });
};

/** apps/web's compact LimitWindows: label and percentage, bar, then pace and reset. */
const LimitWindows = (h: H, m: M, account: Account, now: number, display: UsageDisplay) => {
  const color = normalizeProviderAccentColor(account.accentColor) ?? driverColor(account.driver);
  return h.div
    .class("grid grid-cols-[minmax(0,9rem)_minmax(3rem,1fr)_auto] gap-x-3 gap-y-0.5")
    .children(
      account.limits.windows.flatMap((window) => {
        const pace = paceOf(window, now);
        const key = `${account.id}:${window.id}`;
        return [
          h.span
            .key(`label:${key}`)
            .class("flex min-w-0 items-center gap-2 text-xs")
            .children(
              h.span.class("truncate text-muted-foreground").children(window.label),
              h.span
                .class("ms-auto shrink-0 font-medium text-foreground tabular-nums")
                .children(
                  display.usageLimitsShowUsed
                    ? m(
                        msg`${{ used: usageLimitDisplayPercent(remainingPercent(window), true) }}% used`,
                      )
                    : m(msg`${{ remaining: remainingPercent(window) }}% left`),
                ),
            ),
          WindowBar(h, m, { key, color, window, now, display }),
          h.span
            .key(`reset:${key}`)
            .class(
              "flex items-center gap-2 text-xs whitespace-nowrap text-muted-foreground tabular-nums",
            )
            .children(
              pace && PaceIcon(h, m, pace, key),
              h.span.class("ms-auto shrink-0").children(formatResetsIn(window, now, m) ?? ""),
            ),
        ];
      }),
    );
};

/** apps/web's ResetCredits: what is banked, each with a "Use" that asks before spending it. */
const ResetCredits = (h: H, m: M, account: Account, now: number, banner: UsageLimitsBanner) => {
  const input =
    account.resetCreditInput ??
    (account.instanceId ? { instanceId: account.instanceId } : undefined);
  const credits = account.limits.resetCredits;
  const status = banner.creditStatus?.account === account.id ? banner.creditStatus.text : null;
  if (input === undefined || credits === undefined) return null;
  if (credits.availableCount === 0 && status === null) return null;
  return h.div.class("flex flex-col gap-1 text-xs text-muted-foreground").children(
    resetCreditChoices(credits, input, now, false, m).map((choice) =>
      h.div
        .key(choice.key)
        .class("flex flex-wrap items-center gap-x-3 gap-y-1")
        .children(
          h.span.class("tabular-nums").children(choice.summary),
          choice.availableCount > 0 &&
            Button(h, {
              size: "xs",
              variant: "outline",
              disabled: banner.redeeming !== null || !banner.canRedeem,
              onPress: ComposerMessage.PressedUseCredit({
                account: account.id,
                choice: {
                  key: choice.key,
                  summary: choice.summary,
                  actionLabel: choice.actionLabel,
                  confirmDescription: choice.confirmDescription,
                  availableCount: choice.availableCount,
                  input: choice.input,
                },
              }),
            }).children(
              banner.redeeming?.account === account.id && banner.redeeming.key === choice.key
                ? m(msg("Using…"))
                : choice.actionLabel,
            ),
        ),
    ),
    status !== null && h.span.class("text-foreground").children(status),
  );
};

/** apps/web's ResetCreditDialog: redemption spends a credit, so it asks first. */
const ResetCreditDialog = (h: H, m: M, choice: ResetCreditChoiceView, canRedeem: boolean) =>
  Dialog.AlertRoot(h, {
    key: "reset-credit",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => ComposerMessage.ClosedCreditDialog() }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg("Use a reset credit?"))),
            Dialog.Description(h, dialog).children(choice.confirmDescription),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              onPress: ComposerMessage.ClosedCreditDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: !canRedeem,
              onPress: ComposerMessage.PressedConfirmCredit(),
            }).children(m(msg("Use credit"))),
          ),
        ],
      }),
  });

const UsageLimitsBody = (h: H, m: M, banner: UsageLimitsBanner, display: UsageDisplay) => {
  const { report } = banner;
  const now = Date.parse(report.createdAt);
  return ScrollArea.Root(h, {
    view: (scrollArea) =>
      ScrollArea.Area(h, scrollArea)
        .class("h-auto max-h-[min(24rem,40dvh)]")
        // A click focuses a list that fits too, and Space there still belongs to the composer.
        .attr(
          "aria-keyshortcuts",
          scrollArea.overflowYStart || scrollArea.overflowYEnd ? "Space Shift+Space" : undefined,
        )
        .children(
          ScrollArea.Viewport(h, scrollArea)
            .class(ScrollArea.FADE)
            .children(
              ScrollArea.Content(h, scrollArea).children(
                h.div.class("min-w-0 ps-8 sm:ps-7 flex flex-col gap-2 pt-1 pb-1.5 pe-2").children(
                  report.accounts.map((account) => {
                    const notice = limitsNotice(account.limits, m);
                    const externalUsage = account.limits.externalUsage;
                    return h.div
                      .key(account.id)
                      .class("flex min-w-0 flex-col gap-1")
                      .children(
                        report.accounts.length > 1 &&
                          h.span
                            .class("truncate text-xs text-muted-foreground")
                            .children(AccountSummary(h, m, account, banner.revealed)),
                        notice
                          ? h.span.class("text-xs text-muted-foreground").children(notice)
                          : LimitWindows(h, m, account, now, display),
                        externalUsage &&
                          LinkButton(h, { href: externalUsage.url, variant: "link", size: "sm" })
                            .class("self-start")
                            .children(m(msg("Manage usage"))),
                        ResetCredits(h, m, account, now, banner),
                      );
                  }),
                  report.notices.map((notice) =>
                    h.span.key(notice).class("text-xs text-muted-foreground").children(notice),
                  ),
                  banner.confirmingCredit !== null &&
                    ResetCreditDialog(h, m, banner.confirmingCredit, banner.canRedeem),
                ),
              ),
            ),
          ScrollArea.Scrollbar(h, scrollArea),
        ),
  });
};

/** apps/web's usageLimitsBannerItem: the selected provider's accounts and their limit windows. */
export const usageLimitsBannerItem = (
  h: H,
  m: M,
  banner: UsageLimitsBanner,
  display: UsageDisplay,
): ComposerBannerItem => {
  const { report } = banner;
  const [first] = report.accounts;
  const single = report.accounts.length === 1 && first ? first : null;
  const count = report.accounts.length;
  return {
    id: banner.id,
    variant: "info",
    icon: LucideIcon(h, Gauge, { size: 12 }),
    title: m(msg("Usage limits")),
    description: single
      ? AccountSummary(h, m, single, banner.revealed)
      : m(
          msg`${plural(
            { count },
            {
              one: part`${{ count }} account`,
              other: part`${{ count }} accounts`,
            },
          )}`,
        ),
    dismiss: {
      label: m(msg("Dismiss usage limits")),
      message: ComposerMessage.DismissedUsageLimits(),
    },
    body: UsageLimitsBody(h, m, banner, display),
  };
};
