import type * as Html from "effect/ui/html/Html";
import { redactedPlaceholder } from "../settings/AgentsSourceControlLogic.ts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ServerProvider } from "@t3tools/contracts/server";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  limitPageWindows,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type LimitAccount,
  type LimitPace,
  type LimitPool,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  Ellipsis,
  ExternalLink,
  Gauge,
  Info,
  Ticket,
  TrendingDown,
  TrendingUp,
  TriangleAlert,
} from "lucide";

import { formatUpcomingTimestamp } from "../../lib/time.ts";
import {
  Alert,
  AlertTitle,
  Button,
  Dialog,
  LinkButton,
  LucideIcon,
  Menu,
  Popover,
  Tooltip,
} from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { interleave, part } from "../workflows/workflowUi.ts";
import {
  UsageMessage,
  type LimitSource,
  type ResetCreditChoiceView,
} from "../../domain/usage/usageModel.ts";
import { driverColor } from "./usagePresentation.ts";
import { AccountChip, accountInitials } from "./accountChip.ts";

type H = Html.H<UsageMessage>;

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

export interface LimitsContext {
  readonly m: M;
  readonly now: number;
  readonly timestampFormat: TimestampFormat;
  /** The "Show usage consumed" setting: bars fill with what is used, not drain what is left. */
  readonly showUsed: boolean;
  readonly openSegment: string | null;
  /** The primary environment's id: its accounts are the ones a reset credit can be used on. */
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** The reset being spent, while its redemption runs. */
  readonly redeeming: { readonly account: string; readonly key: string } | null;
  readonly creditStatus: { readonly account: string; readonly text: string } | null;
  /** Accounts whose email the reader revealed; apps/web blurs it until clicked. */
  readonly revealedEmails: ReadonlyArray<string>;
  /** apps/web's "Other models" switch. */
  readonly showOtherModels: boolean;
  /** The provider whose menu is open. */
  readonly limitsMenu: string | null;
}

/** The selected environments' providers as apps/web's limit helpers read them, hidden drivers left out. */
export const limitPresentations = (
  sources: ReadonlyArray<LimitSource>,
  hiddenDrivers: ReadonlySet<string>,
): LimitPresentations =>
  new Map(
    sources.map((source) => [
      source.environmentId,
      {
        entry: { target: { label: source.label } },
        serverConfig: {
          providers: source.providers.filter(
            (provider: ServerProvider) => !hiddenDrivers.has(provider.driver),
          ),
          // apps/web's UsageLimitsSection: a source whose every account is hidden goes too.
          usageLimitSources: source.usageLimitSources?.flatMap((limitSource) => {
            const accounts = limitSource.accounts.filter(
              (account) => !hiddenDrivers.has(account.driver),
            );
            return accounts.length === 0 && limitSource.accounts.length > 0
              ? []
              : [{ ...limitSource, accounts }];
          }),
        },
      },
    ]),
  );

// A tooltip is a child component, so each needs a key unique in the Usage page.
const PaceIcon = (h: H, m: M, pace: LimitPace, key: string) =>
  Tooltip.Trigger(h, {
    key: `pace:${key}`,
    label: m(PACE[pace].label),
    render: (trigger) =>
      // The kit's trigger takes only a <button>; as apps/web's span, it stays out of the tab order.
      trigger(h.button)
        .attr("type", "button")
        .attr("tabindex", "-1")
        .attr("role", "img")
        .attr("aria-label", m(PACE[pace].label))
        .class("inline-flex cursor-default text-muted-foreground")
        .children(LucideIcon(h, PACE[pace].icon, { size: 14 })),
  });

const providerLabel = (driver: string) =>
  providerClients.get(driver as ServerProvider["driver"])?.label ?? driver;

const AccountName = (h: H, m: M, account: LimitAccount, className: string) =>
  account.displayName
    ? h.span.class(className).children(account.displayName)
    : account.email
      ? h.span
          .class("inline-flex min-w-0 items-center", className)
          .children(AccountChip(h, m, account.email))
      : h.span.class(className).children(providerLabel(account.driver));

/**
 * The pace mark: a notch at the bar's top and bottom edges, or a full-height line on a wide
 * single-account bar, clamped so it stays inside at 0% and 100%.
 */
const paceMark = (timeLeft: number | null) =>
  timeLeft === null ? null : { tick: `left:clamp(3px, ${timeLeft}%, calc(100% - 3px))` };

const Row = (h: H, label: string, value: string) =>
  h.div
    .key(label)
    .class("grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3")
    .children(
      h.dt.class("text-muted-foreground").children(label),
      h.dd.class("min-w-0 text-foreground tabular-nums").children(value),
    );

interface Segment {
  readonly key: string;
  readonly account: LimitAccount;
  readonly window: LimitPoolWindow["members"][number]["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly index: number;
  readonly showAccountName: boolean;
}

const SegmentDetails = (h: H, context: LimitsContext, segment: Segment) => {
  const { m, now } = context;
  const { account, window, reset } = segment;
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const redeemEnvironment = account.redeem === null ? null : account.redeem.environmentId;
  const redeemable =
    account.redeem !== null &&
    (account.limits.resetCredits?.availableCount ?? 0) > 0 &&
    account.limits.resetCredits !== undefined;
  const choices =
    redeemable && account.redeem !== null && account.limits.resetCredits !== undefined
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return h.div.class("flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs").children(
    h.div.class("flex min-w-0 flex-col gap-0.5").children(
      h.span.class("flex items-center gap-2 text-sm font-medium text-foreground").children(
        account.redeem
          ? ProviderIcon(h, {
              driver: account.driver,
              displayName: providerLabel(account.driver),
              size: 16,
            })
          : account.email
            ? AccountChip(h, m, account.email)
            : null,
        h.span
          .attr("dir", "auto")
          .class("truncate")
          .children(account.displayName ?? providerLabel(account.driver)),
      ),
      account.email
        ? h.button
            .attr("type", "button")
            .attr("aria-label", m(msg("Toggle account email visibility")))
            .attr(
              "title",
              context.revealedEmails.includes(account.key)
                ? m(msg("Click to hide email"))
                : m(msg("Click to reveal email")),
            )
            .class(
              "w-fit min-w-0 cursor-pointer rounded-sm font-mono text-2xs leading-normal transition hover:text-foreground",
              context.revealedEmails.includes(account.key)
                ? "text-muted-foreground"
                : "select-none text-muted-foreground blur-xs",
            )
            .on("click", UsageMessage.ToggledRevealEmail({ account: account.key }))
            .children(
              context.revealedEmails.includes(account.key)
                ? account.email
                : redactedPlaceholder(account.email),
            )
        : null,
    ),
    h.dl
      .class("flex flex-col gap-1 border-t border-border/60 pt-2.5")
      .children(
        account.plan ? Row(h, m(msg({ context: "subscription plan" })`Plan`), account.plan) : null,
        where
          ? Row(
              h,
              account.environments.length > 0
                ? m(msg("Signed in"))
                : m(msg({ context: "signed in through a source" })`Via`),
              where,
            )
          : null,
      ),
    h.dl
      .class("flex flex-col gap-1 border-t border-border/60 pt-2.5")
      .children(
        Row(
          h,
          context.showUsed
            ? m(msg({ context: "consumed usage" })`Used`)
            : m(msg({ context: "remaining usage" })`Left`),
          `${usageLimitDisplayPercent(remaining, context.showUsed)}%`,
        ),
        window.resetsAt
          ? Row(
              h,
              m(msg({ context: "when the usage window resets" })`Resets`),
              `${formatUpcomingTimestamp(window.resetsAt, context.timestampFormat, now, undefined, m)}${resetsIn ? ` · ${resetsIn}` : ""}`,
            )
          : null,
        timeLeft !== null
          ? Row(
              h,
              m(msg("Even pace")),
              context.showUsed
                ? m(msg`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`)
                : m(msg`${{ timeLeft }}% left by now`),
            )
          : null,
        reset && reset.restoresPercent > 0
          ? Row(
              h,
              m(msg({ context: "a reset credit restores part of the pool" })`Restores`),
              m(msg`+${{ percent: reset.restoresPercent }}% of pool`),
            )
          : null,
      ),
    choices.length > 0
      ? h.div
          .class("flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground")
          .children(
            choices.map((choice) =>
              h.span
                .key(choice.key)
                .class("flex items-center gap-3")
                .children(
                  h.span.class("tabular-nums").children(choice.summary),
                  choice.availableCount > 0 && redeemEnvironment !== null
                    ? Button(h, {
                        variant: "outline",
                        size: "xs",
                        disabled: context.redeeming !== null,
                        onPress: UsageMessage.PressedUseCredit({
                          account: account.key,
                          environmentId: redeemEnvironment,
                          choice: { ...choice } satisfies ResetCreditChoiceView,
                        }),
                      })
                        .class("ms-auto")
                        .children(
                          context.redeeming?.account === account.key &&
                            context.redeeming.key === choice.key
                            ? m(msg("Using…"))
                            : choice.actionLabel,
                        )
                    : null,
                ),
            ),
          )
      : null,
  );
};

const PoolSegment = (h: H, context: LimitsContext, segment: Segment) => {
  const { m, now } = context;
  const { account, window, reset, color, index } = segment;
  const showUsed = context.showUsed;
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const pacePercent = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const mark = paceMark(pacePercent);
  const fullHeightMarker = !segment.showAccountName && pacePercent !== null;
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const name =
    account.displayName ?? (account.email ? accountInitials(account.email) : account.driver);
  // apps/web's refill hatch: in the drained gap when bars show what is left, at the used end
  // of the fill when they show what is used.
  const showRefillHatch = remaining < 100 && Boolean(reset) && segment.refillPercent > 0;
  const hatchWidth = Math.min(100 - remaining, segment.refillPercent);
  const hatchPattern = `background-image:repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%);background-size:7px 7px`;
  const label = [
    showUsed
      ? m(msg`${{ name }}: ${{ used: displayed }}% used`)
      : m(msg`${{ name }}: ${{ remaining }}% left`),
    resetsIn,
    timeLeft === null ? null : m(msg`${{ timeLeft }}% of the window left`),
    credits
      ? m(
          msg`${plural({ count: credits }, { one: gtPart`${{ count: credits }} reset credit banked`, other: gtPart`${{ count: credits }} reset credits banked` })}`,
        )
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  return Popover.Root(h, {
    key: segment.key,
    props: { open: context.openSegment === segment.key, side: "top", sideOffset: 6 },
    onEmit: Popover.events(h, {
      onOpen: () => UsageMessage.RequestedOpenSegment({ key: segment.key }),
      onClose: () => UsageMessage.RequestedCloseSegment(),
    }),
    view: (popover) =>
      h.div.class("contents").children(
        popover
          .trigger({ element: h.button.attr("type", "button") })
          .attr("aria-label", label)
          .attr("style", `grid-column:${index};grid-row:1`)
          .class(
            "relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8",
          )
          .children(
            h.div
              .attr("aria-hidden", "true")
              .class("absolute inset-0 overflow-hidden rounded-md")
              .children(
                h.div
                  .attr("style", `width:${displayed}%`)
                  .class("absolute inset-y-0 left-0 overflow-hidden rounded-md")
                  .children(
                    h.div
                      .attr("style", `background-color:${color}`)
                      .class("absolute inset-0 opacity-35"),
                    showUsed && showRefillHatch && displayed > 0
                      ? h.div
                          .attr("aria-hidden", "true")
                          .attr("style", `width:${(hatchWidth / displayed) * 100}%;${hatchPattern}`)
                          .class("absolute inset-y-0 right-0 opacity-20")
                      : null,
                  ),
                !showUsed && showRefillHatch
                  ? h.div
                      .attr("style", `width:${hatchWidth}%;${hatchPattern}`)
                      .class("absolute inset-y-0 right-0 opacity-20")
                  : null,
                mark === null
                  ? null
                  : h.span
                      .attr("style", mark.tick)
                      .class(
                        "absolute inset-y-0 flex w-1.5 -translate-x-1/2 flex-col justify-between",
                      )
                      .children(
                        // Keep the middle clear when the bar carries an account name or a number.
                        h.span
                          .class(
                            fullHeightMarker
                              ? "flex h-1 justify-center rounded-b-xs bg-background pb-px @2xl/pool:h-full @2xl/pool:rounded-none @2xl/pool:py-0.5"
                              : "flex h-1 justify-center rounded-b-xs bg-background pb-px @2xl/pool:h-1.5 @2xl/pool:py-px",
                          )
                          .children(h.span.class("w-0.5 rounded-full bg-foreground")),
                        h.span
                          .class(
                            fullHeightMarker
                              ? "flex h-1 justify-center rounded-t-xs bg-background pt-px @2xl/pool:hidden"
                              : "flex h-1 justify-center rounded-t-xs bg-background pt-px @2xl/pool:h-1.5 @2xl/pool:py-px",
                          )
                          .children(h.span.class("w-0.5 rounded-full bg-foreground")),
                      ),
              ),
            h.span
              .attr("aria-hidden", "true")
              .class(
                "absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden",
              )
              .children(String(index)),
            h.div
              .class(
                "relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex",
              )
              .children(
                segment.showAccountName
                  ? AccountName(h, m, account, "min-w-0 truncate font-medium text-foreground")
                  : null,
                // A single-account bar repeats the headline percentage.
                segment.showAccountName
                  ? h.span
                      .class("shrink-0 font-semibold text-foreground tabular-nums")
                      .children(`${displayed}%`)
                  : null,
                resetsIn || credits
                  ? h.span
                      .class(
                        "flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums",
                        // The marker uses physical left even in RTL. Keep the badge in the opposite half.
                        fullHeightMarker
                          ? `max-w-[calc(50%-0.5rem)] ${pacePercent > 50 ? "mr-auto" : "ml-auto"}`
                          : "ms-auto",
                      )
                      .children(
                        refillIn ?? "",
                        credits && resetsIn
                          ? h.span
                              .attr("aria-hidden", "true")
                              .class("text-muted-foreground")
                              .children("·")
                          : null,
                        credits
                          ? h.span
                              .attr("aria-hidden", "true")
                              .class("inline-flex items-center gap-0.5 font-semibold")
                              .children(LucideIcon(h, Ticket, { size: 12 }), String(credits))
                          : null,
                      )
                  : null,
              ),
          ),
        Popover.Content(h, popover, { children: [SegmentDetails(h, context, segment)] }),
        context.creditStatus?.account === account.key
          ? h.span
              .attr("role", "status")
              .attr("style", "grid-column:1 / -1")
              .class("text-xs text-muted-foreground")
              .children(
                AccountName(h, m, account, "font-medium text-foreground"),
                " ",
                context.creditStatus.text,
              )
          : null,
      ),
  });
};

const PoolWindowCard = (h: H, context: LimitsContext, pool: LimitPool, window: LimitPoolWindow) => {
  const { m, now } = context;
  const details =
    pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
  const color = driverColor(pool.driver);
  const restores = new Map(window.resets.map((reset) => [reset.member.account.key, reset]));
  const nextRefill = window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const label = details?.label === undefined ? window.label : details.label;
  return h.div
    .key(`${window.kind}:${window.id}`)
    .class(
      "grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]",
    )
    .children(
      h.div.class("flex flex-col gap-1").children(
        label === null ? null : h.span.class("text-sm font-medium text-foreground").children(label),
        h.span
          .class("flex items-baseline gap-2")
          .children(
            h.span
              .class("text-3xl font-semibold text-foreground tabular-nums")
              .children(`${usageLimitDisplayPercent(window.remainingPercent, context.showUsed)}%`),
            h.span
              .class("inline-flex items-center gap-2 text-sm text-muted-foreground")
              .children(
                h.span.children(
                  context.showUsed
                    ? m(msg({ context: "consumed usage percentage" })`used`)
                    : m(msg({ context: "remaining usage percentage" })`left`),
                ),
                window.pace
                  ? PaceIcon(h, m, window.pace, `${pool.driver}:${window.kind}:${window.id}`)
                  : null,
              ),
          ),
        nextRefill && window.columns.length > 1
          ? h.span.class("text-xs text-muted-foreground tabular-nums").children(
              interleave(
                m(
                  msg`${{ refill: part("refill") }} in ${{ duration: formatDuration(nextRefill.at - now, m) }}`,
                ),
                {
                  refill: h.span
                    .key("refill")
                    .class("font-medium text-foreground")
                    .children(`↻ +${nextRefill.restoresPercent}%`),
                },
              ),
            )
          : null,
      ),
      h.div.class("@container/pool min-w-0").children(
        h.div
          .class("grid gap-x-1 gap-y-1")
          .attr("style", `grid-template-columns:repeat(${window.columns.length}, minmax(0, 1fr))`)
          .children(
            window.columns.map((member, position) =>
              member.window
                ? PoolSegment(h, context, {
                    key: `${pool.driver}:${window.kind}:${window.id}:${member.account.key}`,
                    account: member.account,
                    window: member.window,
                    reset: restores.get(member.account.key),
                    refillPercent: member.refillPercent,
                    color: normalizeProviderAccentColor(member.account.accentColor) ?? color,
                    index: position + 1,
                    showAccountName: window.columns.length > 1,
                  })
                : window.kind === "monthly" && member.account.limits.zeroSpendCap
                  ? h.div
                      .key(member.account.key)
                      .attr("style", `grid-column:${position + 1};grid-row:1`)
                      .class(
                        "flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-8 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs",
                      )
                      .children(
                        AccountName(
                          h,
                          m,
                          member.account,
                          "hidden min-w-0 truncate @2xl/pool:inline-flex",
                        ),
                        m(msg("$0 cap")),
                      )
                  : null,
            ),
          ),
      ),
      details?.description
        ? h.p.class("text-xs text-muted-foreground md:col-span-2").children(details.description)
        : null,
    );
};

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

const externalUsageMessage = (m: M, link: ExternalUsageLink) =>
  link.url === CHATGPT_USAGE_URL
    ? m(
        msg(
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
        ),
      )
    : (link.message ?? null);

const ManageUsageButton = (h: H, m: M, link: ExternalUsageLink) =>
  LinkButton(h, { href: link.url, variant: "ghost-muted", size: "xs" }).children(
    m(msg("Manage usage")),
    LucideIcon(h, ExternalLink, { size: 14 }),
  );

/** apps/web's ExternalUsageInfo: a provider with limit bars keeps its usage note behind a button. */
const ExternalUsageInfo = (h: H, context: LimitsContext, link: ExternalUsageLink) => {
  const { m } = context;
  const key = `info:${link.driver}:${link.url}`;
  return Popover.Root(h, {
    key,
    props: { open: context.openSegment === key, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => UsageMessage.RequestedOpenSegment({ key }),
      onClose: () => UsageMessage.RequestedCloseSegment(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: popover.trigger({ element: h.button, openOnHover: true }),
        })
          .attr("aria-label", link.label)
          .children(LucideIcon(h, Info, { size: 14 })),
        Popover.Content(h, popover, {
          popupClass: "w-80",
          popupAttributes: { "aria-label": link.label },
          children: [
            h.div
              .class("flex flex-col items-start gap-1.5 text-xs")
              .children(
                h.p.class("text-foreground").children(externalUsageMessage(m, link)),
                h.p.class("break-words text-muted-foreground").children(link.accounts.join(", ")),
                h.span.class("-ms-2").children(ManageUsageButton(h, m, link)),
              ),
          ],
        }),
      ),
  });
};

/** apps/web PoolSection's menu, with the switch that lists a pool's untouched other models. */
const OtherModelsMenu = (h: H, context: LimitsContext, driver: string, label: string) => {
  const { m } = context;
  return Menu.Root(h, {
    key: `limits-menu:${driver}`,
    props: {
      open: context.limitsMenu === driver,
      items: [
        { value: "other-models", label: m(msg("Other models")), checked: context.showOtherModels },
      ],
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => UsageMessage.RequestedOpenLimitsMenu({ driver }),
      onClose: () => UsageMessage.RequestedCloseLimitsMenu(),
      onPick: (value) => (value === "other-models" ? UsageMessage.ToggledOtherModels() : undefined),
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-xs",
          element: menu.trigger({ element: h.button }),
        })
          .class("-my-0.5 ms-auto")
          .attr("aria-label", m(msg`More actions for ${{ label }}`))
          .children(LucideIcon(h, Ellipsis, { size: 14 })),
        Menu.Popup(h, menu).children(
          Menu.CheckboxItem(h, menu, { value: "other-models", closeOnClick: false })
            .attr("aria-label", m(msg("Other models")))
            .children(h.span.class("col-start-2").children(m(msg("Other models")))),
        ),
      ),
  });
};

/** apps/web's UsageLimitsPooled: each provider's windows pooled across its accounts. */
export const UsageLimits = (
  h: H,
  context: LimitsContext,
  presentations: LimitPresentations,
  error: string | null,
) => {
  const { m, now } = context;
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  // A quota source environments share, such as one hub, shows once.
  const quotaSources = collectHttpQuotaSources(presentations);
  const notices = collectLimitNotices(presentations, m);
  const links = collectExternalUsageLinks(presentations, m);
  return h.div.class("flex flex-col gap-8").children(
    error === null ? null : Alert(h, { variant: "error", size: "sm" }).children(error),
    pools.length === 0 && notices.length === 0 && links.length === 0 && quotaSources.length === 0
      ? h.p
          .class("text-sm text-muted-foreground")
          .children(m(msg("No provider on the selected environments reports subscription limits.")))
      : null,
    pools.map((pool) => {
      const label = providerLabel(pool.driver);
      const { windows, hasOtherModels } = limitPageWindows(pool, context.showOtherModels);
      return h.section
        .key(pool.driver)
        .class("flex flex-col gap-3")
        .children(
          h.div.class("flex items-center gap-1").children(
            h.h2
              .class("flex items-center gap-2 text-sm font-medium text-foreground")
              .children(
                h.span
                  .class("inline-flex size-5 items-center justify-center text-foreground/80")
                  .children(ProviderIcon(h, { driver: pool.driver, displayName: label, size: 16 })),
                label,
              ),
            links
              .filter((link) => link.driver === pool.driver)
              .map((link) => ExternalUsageInfo(h, context, link)),
            hasOtherModels ? OtherModelsMenu(h, context, pool.driver, label) : null,
          ),
          windows.map((window) => PoolWindowCard(h, context, pool, window)),
        );
    }),
    quotaSources.map((source) =>
      h.section
        .key(`quota:${source.key}`)
        .class("space-y-3 rounded-xl border p-4")
        .children(
          h.h2.class("text-sm font-medium").children(source.label),
          (source.quotaAccounts ?? []).map((account) =>
            h.div
              .key(account.id)
              .class("space-y-1")
              .children(
                h.h3.class("text-sm font-medium").children(account.label),
                account.windows.map((window) => {
                  const reset = formatResetsIn(window, now, m);
                  return h.div
                    .key(window.id)
                    .class("flex justify-between gap-3 text-sm text-muted-foreground")
                    .children(
                      h.span.children(window.label),
                      h.span.children(
                        context.showUsed
                          ? m(
                              msg`${{ used: usageLimitDisplayPercent(remainingPercent(window), true) }}% used`,
                            )
                          : m(msg`${{ remaining: remainingPercent(window) }}% left`),
                        reset ? ` · ${reset}` : "",
                      ),
                    );
                }),
              ),
          ),
        ),
    ),
    links
      .filter((link) => !pools.some((pool) => pool.driver === link.driver))
      .map((link) =>
        h.section
          .key(`${link.driver}:${link.url}`)
          .class("flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4")
          .children(
            h.div
              .class("flex min-w-0 flex-1 items-center gap-3")
              .children(
                link.url === CHATGPT_USAGE_URL
                  ? ProviderIcon(h, { driver: "codex", displayName: "OpenAI", size: 20 })
                  : null,
                h.div
                  .class("min-w-0 space-y-1")
                  .children(
                    h.h2.class("text-sm font-medium").children(link.label),
                    h.p
                      .class("text-xs break-words text-muted-foreground")
                      .children(link.accounts.join(", ")),
                    h.p
                      .class("max-w-xl text-xs text-muted-foreground empty:hidden")
                      .children(externalUsageMessage(m, link)),
                  ),
              ),
            ManageUsageButton(h, m, link),
          ),
      ),
    notices.length === 0
      ? null
      : Alert(h, { variant: "warning" }).children(
          LucideIcon(h, TriangleAlert, { size: 16 }),
          notices.map((notice) => AlertTitle(h).key(notice).class("break-words").children(notice)),
        ),
  );
};

/** apps/web's ResetCreditDialog: redemption spends a credit, so it asks first. */
export const ResetCreditDialog = (h: H, m: M, choice: ResetCreditChoiceView) =>
  Dialog.AlertRoot(h, {
    key: "credit",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => UsageMessage.RequestedCloseCreditDialog() }),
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
              onPress: UsageMessage.RequestedCloseCreditDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, { onPress: UsageMessage.PressedConfirmCredit() }).children(
              m(msg("Use credit")),
            ),
          ),
        ],
      }),
  });
