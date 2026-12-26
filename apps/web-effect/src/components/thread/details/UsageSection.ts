import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiAtom from "effect/ui/UiAtom";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerProviders,
  type ServerProvider,
  type ServerConfig as ServerConfigSchema,
} from "@t3tools/contracts/server";
import { TimestampFormat } from "@t3tools/contracts/settings";
import { type ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import {
  type LimitPace,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { msg, part, plural } from "gt-i18n";
import { ChevronDown, TrendingUp } from "lucide";
import type { M } from "gt-i18n";

import { DEFAULT_USAGE_PREFERENCES, usagePreferences } from "../../../domain/usage/usageModel.ts";
import { I18n } from "../../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../../i18n/messages.ts";
import { otherTabWrites, storedAtom } from "../../../lib/storage.ts";
import { formatUpcomingTimestamp } from "../../../lib/time.ts";
import { AppRoute } from "../../../routes.ts";
import { LiveClientSettings } from "../../../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../../../queries/LiveServerConfig.ts";
import * as WorkflowsApi from "../../../services/WorkflowsApi.ts";
import { Button, Collapsible, LucideIcon, Toast, Tooltip } from "../../../ui/index.ts";
import { ProviderIcon } from "../../composer/providerIcons.ts";
import { AccountChip, accountInitials } from "../../usage/accountChip.ts";
import {
  SaveUsageAccess,
  UsageAccessDialog,
  usageAccessAnswers,
  type UsageAccessPrompt,
} from "../../usage/UsageAccess.ts";
import { ROW, SECTION, SECTION_RULE } from "../detailsStyles.ts";
import { ContextWindow } from "../../../domain/thread/detailsData.ts";
import {
  formatContextWindowTokens,
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./usageLogic.ts";

// apps/web ThreadDetailsUsage and ThreadDetailsContext: the thread's provider limit windows and
// its context window, as label, hairline and value rows. Loaded on its own chunk.

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

const UsageSectionProps = Schema.Struct({
  environmentId: EnvironmentId,
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  model: Schema.NullOr(Schema.String),
  context: Schema.NullOr(ContextWindow),
  showUsage: Schema.Boolean,
  showContext: Schema.Boolean,
});

export const UsageSectionMessage = UiSchema.TaggedEnum({
  /** The server config changed; resets are measured from the time it arrived. */
  ReceivedConfig: {},
  ReadClock: { nowMs: Schema.Number },
  PressedRow: {},
  ReceivedCanAnswerAccess: { canAnswer: Schema.Boolean },
  PressedSetUpAccess: {},
  RequestedCloseAccess: {},
  ToggledAccess: { key: Schema.String, checked: Schema.Boolean },
  PressedAnswerAccess: { allow: Schema.Boolean },
  CompletedSaveAccess: { error: Schema.NullOr(Schema.String) },
  ToggledLimitGroup: {
    key: Schema.String,
    open: Schema.Boolean,
    groupKeys: Schema.Array(Schema.String),
  },
  /** Another tab saved which provider rows are closed (apps/web's useLocalStorage follows it). */
  ChangedLimitGroupsElsewhere: { raw: Schema.NullOr(Schema.String) },
});
type UsageSectionMessage = typeof UsageSectionMessage.Type;
type H = Html.H<UsageSectionMessage>;

export type Tone = "error" | "warning" | null;
const limitTone = (left: number, ahead: boolean): Tone =>
  left <= 10 ? "error" : left <= 20 || ahead ? "warning" : null;

export interface Row {
  readonly key: string;
  readonly label: string;
  /** Bar fill from 0 to 100; null hides the bar. */
  readonly fill: number | null;
  readonly tone: Tone;
  readonly tick: number | null;
  readonly value: string;
  readonly ariaValue: string;
  readonly tooltip: ReadonlyArray<string>;
  /** Tooltip details a screen reader reads after the value, as part of the row's name. */
  readonly description?: ReadonlyArray<string> | undefined;
  /** apps/web's disk tooltip, in place of `tooltip`'s lines. */
  readonly storage?: StorageTooltip | undefined;
  readonly muted: boolean;
  readonly opensUsage: boolean;
}

export interface StorageTooltip {
  readonly warning: {
    readonly tone: "error" | "warning";
    readonly lines: ReadonlyArray<string>;
  } | null;
  readonly headline: string;
  readonly detail: string;
  readonly disks: ReadonlyArray<{
    readonly key: string;
    readonly name: string;
    readonly t3: boolean;
    readonly usage: string;
    readonly percent: string;
  }>;
}

function storageTooltip<Msg>(h: Html.H<Msg>, storage: StorageTooltip) {
  const { warning } = storage;
  return [
    ...(warning === null ? [] : warning.lines).map((line, index) =>
      h.span
        .key(`warning:${index}`)
        .class(
          index > 0
            ? "text-muted-foreground"
            : warning?.tone === "error"
              ? "text-error-foreground"
              : "text-warning-foreground",
        )
        .children(line),
    ),
    h.div
      .key("summary")
      .class(
        "flex flex-col gap-0.5",
        storage.warning !== null && "mt-1.5 border-t border-border/60 pt-1.5",
      )
      .children(
        h.span.class("text-foreground").children(storage.headline),
        h.span.class("text-muted-foreground").children(storage.detail),
      ),
    storage.disks.length > 0 &&
      h.div
        .key("disks")
        .class(
          "mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums",
        )
        .children(
          storage.disks.map((disk) =>
            h.div
              .key(disk.key)
              .class("col-span-3 grid grid-cols-subgrid items-baseline")
              .children(
                h.span.class("flex min-w-0 items-baseline gap-1.5").children(
                  // apps/web: a mount point reads left to right; a volume's name, as named.
                  h.span
                    .attr("dir", disk.name === disk.key ? "ltr" : "auto")
                    .class("truncate text-foreground")
                    .children(disk.name),
                  disk.t3 && h.span.class("shrink-0 text-3xs text-muted-foreground").children("T3"),
                ),
                h.span.class("whitespace-nowrap text-end text-foreground/80").children(disk.usage),
                h.span
                  .class("whitespace-nowrap text-end text-muted-foreground")
                  .children(disk.percent),
              ),
          ),
        ),
  ];
}

/** One label, hairline bar and value row; `onPress` is the message a row that opens Usage sends. */
export function usageRow<Msg>(h: Html.H<Msg>, m: M, row: Row, onPress?: Msg) {
  // A description is only read on focus, so NVDA browse mode would skip these details.
  const label = [
    m(msg`${{ label: row.label }}: ${{ value: row.ariaValue }}`),
    ...(row.description ?? []),
  ].join(". ");
  const content = [
    h.span
      .class("max-w-28 truncate text-muted-foreground group-hover:text-foreground")
      .children(row.label),
    row.fill !== null &&
      h.span
        .class(
          "relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline",
        )
        .children(
          row.fill > 0 &&
            h.span
              .class(
                "absolute inset-y-0 left-0 rounded-full",
                "forced-colors:bg-[Highlight]",
                row.tone === "error"
                  ? "bg-error"
                  : row.tone === "warning"
                    ? "bg-warning"
                    : row.muted
                      ? "bg-muted-foreground"
                      : "bg-foreground/80",
              )
              .style({ width: `max(${row.fill}%, 6px)` }),
          row.tick !== null &&
            h.span
              .attr("aria-hidden", "true")
              .class("absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75")
              .style({ left: `clamp(0.5px, ${row.tick}%, calc(100% - 0.5px))` }),
        ),
    h.span
      .class(
        // Text-only rows span the bar column so they never widen the shared value column.
        "text-end font-medium whitespace-nowrap tabular-nums",
        row.fill === null && "col-span-2",
        row.tone === "error"
          ? "text-error-foreground"
          : row.tone === "warning"
            ? "text-warning-foreground"
            : row.fill === null
              ? "text-muted-foreground"
              : "text-foreground/80",
      )
      .children(row.value),
  ];
  const lines = row.opensUsage ? [...row.tooltip, m(msg("Open usage"))] : row.tooltip;
  const rowClass = [
    "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:hover:bg-white/[0.08]",
    row.opensUsage
      ? "group w-full cursor-pointer text-left active:bg-black/[0.06] dark:active:bg-white/[0.12]"
      : "cursor-default",
  ];
  return Tooltip.Trigger(h, {
    key: row.key,
    side: "left",
    sideOffset: 16,
    label:
      row.storage === undefined
        ? h.div.class("flex flex-col gap-0.5").children(
            lines.map((line, index) =>
              h.span
                .key(String(index))
                .class(index === 0 ? "text-foreground" : "text-muted-foreground")
                .children(line),
            ),
          )
        : h.div.class("flex flex-col gap-0.5").children(storageTooltip(h, row.storage)),
    render: (trigger) =>
      row.opensUsage
        ? trigger(h.button)
            .attr("type", "button")
            .attr("aria-label", label)
            .class(...rowClass)
            .on("click", () => onPress)
            .children(...content)
        : trigger(h.button.attr("type", "button"))
            .attr("aria-label", label)
            .class(...rowClass)
            .children(...content),
  });
}

/** The client settings a limit row reads: its reset time's format, and used or left. */
export interface UsageDisplay {
  readonly timestampFormat: TimestampFormat;
  readonly showUsed: boolean;
}

/** apps/web limitReading's weekly accounts: a weekly pool's accounts that report a window. */
function weeklyMembers(window: LimitPoolWindow) {
  return window.kind === "weekly" && window.columns.length > 1
    ? window.columns.flatMap((column) => (column.window === null ? [] : [column]))
    : null;
}

function limitReading(
  window: ServerProviderUsageWindow | LimitPoolWindow,
  now: number,
  showUsed: boolean,
) {
  const pool = "members" in window ? window : null;
  const members = pool === null ? null : weeklyMembers(pool);
  // The Usage page weights some plans by capacity. Here each reporting account counts once.
  const left =
    members !== null && members.length > 0
      ? Math.round(
          100 -
            members.reduce((sum, member) => sum + member.window.usedPercent, 0) / members.length,
        )
      : pool
        ? pool.remainingPercent
        : remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = pool ? pool.pace : paceOf(window, now);
  const timeLeft = pool ? pool.paceRemainingPercent : paceRemainingPercent(window, now);
  const next = pool && nextPoolReset(pool, now);
  // A pooled limit can be ahead on average but refill before it runs out.
  const untilReset = pool ? next && paceRemainingPercent(next.member.window, now) : timeLeft;
  const ahead =
    pace === "ahead" && left > 0 && untilReset !== null && left < untilReset && untilReset < 100;
  return {
    window,
    pool,
    weeklyMembers: members,
    left,
    displayed,
    pace,
    timeLeft,
    next,
    ahead,
    tone: limitTone(left, ahead),
  };
}

type LimitReading = ReturnType<typeof limitReading>;

/** One limit in an open provider row: a tile whose fill is the balance, as apps/web's LimitRow. */
export interface LimitTile {
  readonly key: string;
  readonly label: string;
  /** The pool account the tile is for: its email draws a chip, any other name shows as text. */
  readonly chip: string | null;
  readonly name: string | null;
  readonly fill: number;
  readonly tick: number | null;
  readonly tone: Tone;
  readonly ahead: boolean;
  readonly value: string;
  readonly ariaLabel: string;
  readonly title: string;
  readonly details: ReadonlyArray<string>;
  readonly wide: boolean;
}

function limitTile(
  m: M,
  key: string,
  reading: LimitReading,
  now: number,
  display: UsageDisplay,
  accountLabel: string | undefined,
  member?: LimitPoolMember,
): LimitTile {
  const { window, pool, left, displayed, pace, timeLeft, next, ahead, tone } = reading;
  const { showUsed } = display;
  const accounts = pool?.members.length ?? 1;
  const from = member ? poolSources({ members: [member] }) : pool && poolSources(pool);
  const name = member?.account.displayName ?? member?.account.email;
  const chip = name?.includes("@") ? name : null;
  const identity = chip ? m(msg`Account ${{ initials: accountInitials(chip) }}`) : name;
  const sources = from
    ? [...from.hubs, ...(from.signedIn ? [m(msg("Signed-in accounts"))] : [])]
    : [];
  const resetsAt = "members" in window ? next?.member.window.resetsAt : window.resetsAt;
  const resetAt = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const reset =
    resetsAt && resetAt > now
      ? {
          duration: formatDuration(resetAt - now, m),
          time: formatUpcomingTimestamp(resetsAt, display.timestampFormat, now, undefined, m),
        }
      : null;
  const timing = [
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${m(msg`${{ timeLeft }}% of the window left`)}`
      : null,
    reset
      ? accounts > 1 && next
        ? m(
            msg`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`,
          )
        : m(msg`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`)
      : null,
    sources.length > 0 ? m(msg`From ${{ sources: sources.join(", ") }}`) : null,
  ].filter((detail) => detail !== null);
  const account = identity || accountLabel;
  const details = account ? [account, ...timing] : timing;
  const title = showUsed
    ? accounts > 1
      ? m(
          msg`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`,
        )
      : m(msg`${{ label: window.label }}: ${{ used: displayed }}% used`)
    : accounts > 1
      ? m(msg`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`)
      : m(msg`${{ label: window.label }}: ${{ left }}% left`);
  const ariaValue = showUsed ? m(msg`${{ used: displayed }}% used`) : m(msg`${{ left }}% left`);
  return {
    key,
    label: window.label,
    chip,
    name: chip === null ? (name ?? null) : null,
    fill: displayed,
    tick: timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
    tone,
    ahead,
    value: `${displayed}%`,
    // A description is only read on focus, so NVDA browse mode would skip these details.
    ariaLabel: [
      accounts > 1 ? title : m(msg`${{ label: window.label }}: ${{ value: ariaValue }}`),
      ...timing,
      ...(account ? [account] : []),
    ].join(". "),
    title,
    details,
    wide: member !== undefined || window.label.length > 9 || window.label.includes("·"),
  };
}

/** apps/web's collapsible provider row: one agent's or account's limits under one header. */
export interface LimitGroup {
  readonly key: string;
  readonly driver: ServerProvider["driver"] | undefined;
  readonly label: string;
  readonly accountLabel: string | undefined;
  /** Accounts in the group's pool; the open header names more than one. */
  readonly accounts: number;
  /** The general weekly window the closed header names, when the group has one. */
  readonly weeklyLabel: string | null;
  /** What the closed header shows: the weekly balance, or up to three balances. */
  readonly summary: ReadonlyArray<{
    readonly key: string;
    readonly value: string;
    readonly tone: Tone;
    readonly srLabel: string | null;
  }>;
  readonly overflow: number;
  /** A group with a weekly balance starts closed; any other starts open. */
  readonly closedByDefault: boolean;
  readonly tiles: ReadonlyArray<LimitTile>;
}

type LimitEntry = {
  readonly key: string;
  readonly window: ServerProviderUsageWindow | LimitPoolWindow;
  readonly accountLabel: string | undefined;
  readonly driver: ServerProvider["driver"] | undefined;
};

/** apps/web ThreadDetailsUsage's groups: limits by agent and quota account, in first-seen order. */
export function limitGroups(
  m: M,
  entries: ReadonlyArray<LimitEntry>,
  provider: ServerProvider | undefined,
  now: number,
  display: UsageDisplay,
): ReadonlyArray<LimitGroup> {
  const byKey = new Map<string, Array<LimitEntry>>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.driver, entry.accountLabel]);
    const group = byKey.get(key);
    if (group === undefined) byKey.set(key, [entry]);
    else group.push(entry);
  }
  return [...byKey].flatMap(([key, group]) => {
    const [first] = group;
    if (first === undefined) return [];
    const { driver, accountLabel } = first;
    const pool = "members" in first.window ? first.window : null;
    const limits = group.map((entry) => ({
      key: entry.key,
      reading: limitReading(entry.window, now, display.showUsed),
    }));
    // Only native Claude windows use seven_day to distinguish the general allowance.
    const weeklyLimits = limits.filter(
      ({ reading }) =>
        reading.window.kind === "weekly" &&
        (accountLabel !== undefined ||
          driver !== "claudeAgent" ||
          reading.window.id === "seven_day"),
    );
    const [weekly] = weeklyLimits;
    const summary = weekly ? [weekly] : limits.length > 3 ? limits.slice(0, 2) : limits;
    return [
      {
        key,
        driver,
        label:
          (driver === provider?.driver && !pool && provider?.displayName?.trim()) ||
          (driver ? (providerClients.get(driver)?.label ?? driver) : m(msg("Usage limits"))),
        accountLabel,
        accounts: pool?.columns.length ?? 1,
        weeklyLabel: weekly ? weekly.reading.window.label : null,
        summary: summary.map(({ key, reading }) => ({
          key,
          value: `${reading.displayed}%`,
          tone: reading.tone,
          srLabel: weekly ? null : reading.window.label,
        })),
        overflow: (weekly ? weeklyLimits : limits).length - summary.length,
        closedByDefault: weekly !== undefined,
        tiles: limits.flatMap(({ key, reading }) =>
          reading.weeklyMembers === null
            ? [limitTile(m, key, reading, now, display, accountLabel)]
            : reading.weeklyMembers.map((member) =>
                limitTile(
                  m,
                  JSON.stringify([key, member.account.key]),
                  limitReading(member.window, now, display.showUsed),
                  now,
                  display,
                  accountLabel,
                  member,
                ),
              ),
        ),
      },
    ];
  });
}

const LegacyCollapsedLimitGroups = Schema.Array(Schema.String);
const CollapsedLimitGroups = Schema.Union([
  LegacyCollapsedLimitGroups,
  Schema.Record(Schema.String, Schema.Boolean),
]);
type CollapsedLimitGroups = typeof CollapsedLimitGroups.Type;
const isLegacyCollapsed = Schema.is(LegacyCollapsedLimitGroups);
const decodeCollapsedLimits = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.toCodecJson(CollapsedLimitGroups)),
);

/** apps/web's saved provider rows, per thread environment and agent: which ones are closed. */
export const CollapsedLimits = UiAtom.family(
  Atom.family((key: string) => storedAtom(key, CollapsedLimitGroups, () => ({}))),
  { name: "ThreadDetailsCollapsedLimits", schema: CollapsedLimitGroups },
);

export const collapsedLimitsKey = (
  environmentId: EnvironmentId,
  providerInstanceId: ProviderInstanceId | null,
) =>
  `t3code:thread-details:collapsed-limits:${JSON.stringify([environmentId, providerInstanceId])}`;

/** The old array named the closed rows and implicitly marked every other visible one open. */
const collapsedGroups = (
  value: CollapsedLimitGroups,
  groupKeys: ReadonlyArray<string>,
): Readonly<Record<string, boolean>> =>
  isLegacyCollapsed(value)
    ? Object.fromEntries([
        ...groupKeys.map((key) => [key, false] as const),
        ...value.map((key) => [key, true] as const),
      ])
    : value;

const limitValueColor = (tone: Tone) =>
  tone === "error"
    ? "text-error-foreground"
    : tone === "warning"
      ? "text-warning-foreground"
      : "text-foreground";

const limitTileView = (h: H, m: M, tile: LimitTile) =>
  Tooltip.Trigger(h, {
    key: tile.key,
    side: "left",
    sideOffset: 16,
    label: h.div.class("flex flex-col gap-0.5 text-muted-foreground").children(
      h.span.class("text-foreground").children(tile.title),
      tile.details.map((detail) => h.span.key(detail).children(detail)),
      h.span.children(m(msg("Open usage"))),
    ),
    render: (trigger) =>
      trigger(h.button.attr("type", "button"))
        .attr("aria-label", tile.ariaLabel)
        .class(
          "relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow cursor-pointer items-center justify-between gap-1 rounded-md px-2 py-1 text-left text-foreground/80 outline-none hover:bg-black/[0.035] hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:active:bg-white/[0.12] dark:data-popup-open:bg-white/[0.08]",
          tile.wide ? "basis-full" : "basis-[45%]",
        )
        .on("click", () => UsageSectionMessage.PressedRow())
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class(
              "pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]",
            )
            .children(
              h.span
                .class(
                  "absolute inset-y-0 start-0",
                  tile.tone === "error"
                    ? "bg-error/15"
                    : tile.tone === "warning"
                      ? "bg-warning/15"
                      : "bg-foreground/10",
                )
                .style({ width: `${tile.fill}%` }),
              tile.tick !== null &&
                h.span
                  .class("absolute inset-y-0 w-px border-y-5 border-foreground/50")
                  .style({ insetInlineStart: `clamp(3px, ${tile.tick}%, calc(100% - 4px))` }),
            ),
          h.span
            .class("flex min-w-0 items-center gap-1.5 wrap-anywhere")
            .children(
              tile.label,
              tile.chip !== null
                ? AccountChip(h, m, tile.chip)
                : tile.name !== null &&
                    h.span.class("truncate text-muted-foreground").children(tile.name),
            ),
          h.span
            .class(
              "inline-flex shrink-0 items-center gap-0.5 font-medium tabular-nums",
              limitValueColor(tile.tone),
              tile.tone !== null && "light:brightness-85",
            )
            .children(
              tile.ahead &&
                LucideIcon(h, TrendingUp, { size: 12 })
                  .attr("class", "size-3")
                  .attr("aria-hidden", "true"),
              tile.value,
            ),
        ),
  });

const limitGroupView = (
  h: H,
  m: M,
  group: LimitGroup,
  open: boolean,
  showUsed: boolean,
  groupKeys: ReadonlyArray<string>,
) =>
  Collapsible.Root(h, {
    key: group.key,
    props: { open },
    onEmit: Collapsible.events(h, {
      onToggle: (next) =>
        UsageSectionMessage.ToggledLimitGroup({ key: group.key, open: next, groupKeys }),
    }),
    view: (fold) =>
      fold.root(h.div.class("col-span-3 min-w-0")).children(
        fold.trigger(h.button.attr("type", "button").class(ROW, "group/limits")).children(
          group.driver !== undefined &&
            ProviderIcon(h, { driver: group.driver, displayName: group.label, size: 16 }),
          h.span.class("flex min-w-0 items-baseline gap-1.5").children(
            h.span.class("truncate").children(group.label),
            group.weeklyLabel !== null &&
              h.span
                .class(
                  "truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:hidden",
                )
                .children(group.weeklyLabel),
            group.accountLabel !== undefined
              ? h.span
                  .class("truncate text-xs font-normal text-muted-foreground")
                  .children(group.accountLabel)
              : group.accounts > 1 &&
                  h.span
                    .class(
                      "hidden truncate text-xs font-normal text-muted-foreground group-aria-expanded/limits:inline",
                    )
                    .children(
                      m(
                        msg`${plural(
                          { count: group.accounts },
                          {
                            one: part`${{ count: group.accounts }} account`,
                            other: part`${{ count: group.accounts }} accounts`,
                          },
                        )}`,
                      ),
                    ),
          ),
          h.span.class("ms-auto flex shrink-0 items-center gap-2").children(
            h.span
              .class(
                "flex items-center text-xs tabular-nums group-aria-expanded/limits:hidden",
                group.weeklyLabel !== null ? "gap-1.5" : "gap-3",
              )
              .children(
                group.summary.map((entry) =>
                  h.span
                    .key(entry.key)
                    .class(limitValueColor(entry.tone))
                    .children(
                      entry.srLabel !== null &&
                        h.span.class("sr-only").children(`${entry.srLabel} `),
                      entry.value,
                    ),
                ),
                group.overflow > 0 &&
                  h.span.class("text-muted-foreground").children(`+${group.overflow}`),
              ),
            h.span
              .class("sr-only group-aria-expanded/limits:hidden")
              .children(
                showUsed
                  ? m(msg({ context: "consumed usage" })`Used`)
                  : m(msg({ context: "remaining usage" })`Left`),
              ),
            LucideIcon(h, ChevronDown, { size: 16 }).attr(
              "class",
              "size-4 shrink-0 -rotate-90 text-muted-foreground transition-transform group-aria-expanded/limits:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/limits:rotate-90",
            ),
          ),
        ),
        Collapsible.Panel(h, fold)?.children(
          h.div
            .class("mx-px flex flex-wrap gap-x-3 gap-y-1 px-2.5 pt-0.5")
            .children(group.tiles.map((tile) => limitTileView(h, m, tile))),
        ),
      ),
  });

/** The agent whose limits wait on usage access, as the dialog asks about it. */
const accessPromptOf = (
  props: typeof UsageSectionProps.Type,
  providers: ServerProviders,
): UsageAccessPrompt | null => {
  const provider = providers.find((entry) => entry.instanceId === props.providerInstanceId);
  return provider === undefined
    ? null
    : {
        environmentId: props.environmentId,
        environmentLabel: "",
        instanceId: provider.instanceId,
        driver: provider.driver,
      };
};

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
const accessRow = (h: H, m: M, canAnswer: boolean) =>
  h.div
    .key("usage-access")
    .class("col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5")
    .children(
      h.span
        .class("text-muted-foreground")
        .children(m(msg({ context: "usage limits row label" })`Limits`)),
      h.span.class("col-span-2 text-end").children(
        canAnswer
          ? Button(h, {
              size: "micro",
              variant: "outline",
              onPress: UsageSectionMessage.PressedSetUpAccess(),
            }).children(m(msg({ context: "allow reading an agent's usage limits" })`Set up`))
          : h.span.class("text-muted-foreground").children(m(msg("Unavailable"))),
      ),
    );

function contextRow(m: M, locale: string | undefined, usage: ContextWindow): Row {
  const maxTokens = usage.maxTokens !== null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const usedTokens = formatContextWindowTokens(usage.usedTokens, localeOf(m));
  const tokens = (count: number) => formatContextWindowTokens(count, localeOf(m));
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  // NVDA splits browse mode lines at 100 characters, so the spoken details stay shorter than the tooltip.
  const description = [
    maxTokens !== null
      ? m(msg`${{ used: usedTokens }} of ${{ max: tokens(maxTokens) }} tokens`)
      : null,
    inputTokens !== null ? m(msg`Input: ${{ tokens: tokens(inputTokens) }}`) : null,
    inputTokens !== null && cachedInputTokens !== null && cachedInputTokens > 0
      ? m(
          msg({
            context: "input tokens read from the cache",
          })`Cached: ${{ tokens: tokens(cachedInputTokens) }}`,
        )
      : null,
    outputTokens !== null ? m(msg`Output: ${{ tokens: tokens(outputTokens) }}`) : null,
    threshold !== null && threshold > 0
      ? m(
          msg({
            context: "token count at which the context is compacted automatically",
          })`Compacts at ${{ tokens: tokens(threshold) }}`,
        )
      : null,
  ].filter((detail) => detail !== null);
  return {
    key: "context",
    description,
    label: m(msg({ context: "context window row label" })`Context`),
    fill: used,
    tone: used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null,
    tick,
    muted: true,
    opensUsage: false,
    value:
      maxTokens !== null
        ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, localeOf(m))}`
        : usedTokens,
    ariaValue: used !== null ? m(msg`${{ used }}% used`) : m(msg`${{ usedTokens }} tokens used`),
    tooltip: [
      used !== null
        ? m(msg`Context: ${{ used }}% used`)
        : m(msg`Context: ${{ usedTokens }} tokens used`),
      ...(maxTokens !== null
        ? [
            m(
              msg`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`,
            ),
          ]
        : []),
      ...(usage.inputTokens !== null
        ? [
            usage.cachedInputTokens !== null && usage.cachedInputTokens > 0
              ? m(
                  msg`Input: ${{ tokens: usage.inputTokens.toLocaleString(locale) }}, ${{ cached: usage.cachedInputTokens.toLocaleString(locale) }} cached`,
                )
              : m(msg`Input: ${{ tokens: usage.inputTokens.toLocaleString(locale) }}`),
          ]
        : []),
      ...(usage.outputTokens !== null
        ? [m(msg`Output: ${{ tokens: usage.outputTokens.toLocaleString(locale) }}`)]
        : []),
      ...(threshold !== null && threshold > 0
        ? [
            m(
              msg`Compacts automatically at about ${{ tokens: threshold.toLocaleString(locale) }} tokens.`,
            ),
          ]
        : []),
    ],
  };
}

const providersOf = (config: AsyncResult.AsyncResult<ServerConfigSchema, never>) =>
  Option.getOrElse(
    Option.map(AsyncResult.value(config), (value) => value.providers),
    (): ServerProviders => [],
  );

/** apps/web: a usage row opens the Usage page on Limits, which the page reads as it opens. */
const ShowUsageLimits = Command.make("t3/thread/details/ShowUsageLimits", { args: {} }, () =>
  Effect.gen(function* () {
    const current = Option.getOrElse(yield* usagePreferences.get, () => DEFAULT_USAGE_PREFERENCES);
    yield* usagePreferences.set({ ...current, metric: "limits" });
    return Component.noop;
  }),
);

export class ReadNow extends Command.Service<ReadNow>()("t3/thread/details/ReadNow", {
  args: {},
  success: UsageSectionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => UsageSectionMessage.ReadClock({ nowMs })),
    ),
  );
}

export const UsageSection = Html.component({
  name: "ThreadDetailsUsage",
  props: UsageSectionProps,
  model: Schema.Struct({
    nowMs: Schema.Number,
    canAnswerAccess: Schema.Boolean,
    accessOpen: Schema.Boolean,
    accessDeclined: Schema.Array(Schema.String),
  }),
  message: UsageSectionMessage,
  reads: {
    i18n: I18n,
    collapsedLimits: {
      provider: CollapsedLimits,
      select: (_model, props) => collapsedLimitsKey(props.environmentId, props.providerInstanceId),
    },
  },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => (props.showUsage ? { environmentId: props.environmentId } : undefined),
      restore: false,
      onChange: (result) =>
        AsyncResult.isSuccess(result) ? UsageSectionMessage.ReceivedConfig() : undefined,
    },
    settings: {
      query: LiveClientSettings,
      args: ({ props }) => (props.showUsage ? {} : undefined),
      restore: false,
    },
  },
})
  .make({
    init: () => ({
      nowMs: 0,
      canAnswerAccess: false,
      accessOpen: false,
      accessDeclined: [],
    }),
    update: {
      ReceivedConfig: ($) => $.run(ReadNow.make()),
      ReadClock: ($, { nowMs }) => $.evolve({ nowMs }),
      PressedRow: ($) =>
        $.run(ShowUsageLimits.make(), Router.push(AppRoute, AppRoute.Usage()).pipe(Command.asNoop)),
      ReceivedCanAnswerAccess: ($, { canAnswer }) => $.evolve({ canAnswerAccess: canAnswer }),
      PressedSetUpAccess: ($) => $.evolve({ accessOpen: true, accessDeclined: [] }),
      RequestedCloseAccess: ($) => $.evolve({ accessOpen: false }),
      ToggledAccess: ($, { key, checked }) =>
        $.evolve({
          accessDeclined: (declined) =>
            checked
              ? declined.filter((entry) => entry !== key)
              : [...declined.filter((entry) => entry !== key), key],
        }),
      PressedAnswerAccess: ($, { allow }) => {
        const prompt = accessPromptOf($.props, providersOf($.queries.config));
        return prompt === null
          ? $.model
          : $.run(
              SaveUsageAccess.make({
                answers: usageAccessAnswers([prompt], $.model.accessDeclined, allow),
              }).pipe(Command.map((error) => UsageSectionMessage.CompletedSaveAccess({ error }))),
            );
      },
      ToggledLimitGroup: ($, { key, open, groupKeys }) =>
        $.run(
          CollapsedLimits.set(
            collapsedLimitsKey($.props.environmentId, $.props.providerInstanceId),
            {
              ...collapsedGroups($.reads.collapsedLimits, groupKeys),
              [key]: !open,
            },
          ),
        ),
      ChangedLimitGroupsElsewhere: ($, { raw }) => {
        const value = raw === null ? {} : Option.getOrNull(decodeCollapsedLimits(raw));
        return value === null
          ? $.model
          : $.run(
              CollapsedLimits.set(
                collapsedLimitsKey($.props.environmentId, $.props.providerInstanceId),
                value,
              ),
            );
      },
      CompletedSaveAccess: ($, { error }) =>
        error === null
          ? $.evolve({ accessOpen: false })
          : $.send(
              Toast.Owner,
              Toast.add({
                id: "usage-access",
                variant: "error",
                title: messagesFor($.reads.i18n.locale)(msg("Could not save usage access")),
                description: error,
              }),
            ),
    },
    subscriptions: ({ props }) => [
      props.showUsage &&
        Subscription.make(
          "collapsed-limits-elsewhere",
          collapsedLimitsKey(props.environmentId, props.providerInstanceId),
          (key) =>
            otherTabWrites(key).pipe(
              Stream.map((raw) => UsageSectionMessage.ChangedLimitGroupsElsewhere({ raw })),
            ),
        ),
      props.showUsage &&
        Subscription.make(
          "usage-access",
          Stream.unwrap(
            Effect.map(WorkflowsApi.WorkflowsApi, (api) =>
              api.usage.accessContext.pipe(
                Stream.map((context) => context.canAnswer),
                Stream.changes,
                Stream.map((canAnswer) =>
                  UsageSectionMessage.ReceivedCanAnswerAccess({ canAnswer }),
                ),
              ),
            ),
          ),
        ),
    ],
    view: (h, state) => {
      const config = Option.getOrNull(AsyncResult.value(h.queries.config));
      const model = {
        ...state,
        providers: providersOf(h.queries.config),
        sources: config?.usageLimitSources ?? [],
        display: Option.getOrElse(
          Option.map(AsyncResult.value(h.queries.settings), (settings): UsageDisplay => ({
            timestampFormat: settings.timestampFormat,
            showUsed: settings.usageLimitsShowUsed,
          })),
          (): UsageDisplay => ({ timestampFormat: "locale", showUsed: false }),
        ),
      };
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const now = model.nowMs;
      const resolved = props.showUsage
        ? resolveThreadDetailsLimits(
            props.providerInstanceId,
            props.model,
            model.providers,
            model.sources,
            now,
          )
        : null;
      const quotas = props.showUsage
        ? resolveThreadHttpQuotas(props.providerInstanceId, model.sources)
        : [];
      const accessPrompt =
        resolved?.kind === "instance" &&
        resolved.limits.needsUsageAccess === true &&
        props.providerInstanceId !== null
          ? accessPromptOf(props, model.providers)
          : null;
      const limits = resolved?.kind === "instance" ? resolved.limits : null;
      const notice = limits === null ? null : limitsNotice(limits, m);
      const noticeRow: Row | null =
        accessPrompt === null && notice !== null && quotas.length === 0
          ? {
              key: "notice",
              label: m(msg({ context: "usage limits row label" })`Limits`),
              fill: null,
              tone: null,
              tick: null,
              value: m(msg("Unavailable")),
              ariaValue: m(msg("Unavailable")),
              tooltip: [notice],
              description: [notice],
              muted: false,
              opensUsage: true,
            }
          : null;
      const provider = model.providers.find(
        (entry) => entry.instanceId === props.providerInstanceId,
      );
      const windows =
        resolved?.kind === "pool"
          ? resolved.windows
          : notice !== null || limits === null
            ? []
            : limits.windows;
      const groups = limitGroups(
        m,
        [
          ...windows.map((window) => ({
            key: `${window.kind}:${window.id}`,
            window,
            accountLabel: undefined,
            driver: "members" in window ? window.members[0]?.account.driver : provider?.driver,
          })),
          ...quotas.map((quota) => ({ ...quota, driver: provider?.driver })),
        ],
        provider,
        now,
        model.display,
      );
      const groupKeys = groups.map((group) => group.key);
      const collapsed = collapsedGroups(h.reads.collapsedLimits, groupKeys);
      const context =
        props.showContext && props.context !== null
          ? contextRow(m, h.reads.i18n.locale, props.context)
          : null;
      const section = (
        id: string,
        title: string,
        compact: boolean,
        ...content: ReadonlyArray<View.Input<UsageSectionMessage>>
      ) =>
        h.section
          .key(id)
          .attr("aria-label", title)
          .attr("data-thread-details-compact-rows", compact ? "" : undefined)
          .class(SECTION, SECTION_RULE)
          .children(
            h.div
              .class("grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 gap-y-1 text-xs")
              .children(...content),
          );
      return h.div.class("contents").children(
        (accessPrompt !== null || noticeRow !== null || groups.length > 0) &&
          section(
            "usage",
            m(msg("Usage limits")),
            accessPrompt !== null || groups.length === 0,
            accessPrompt !== null && accessRow(h, m, model.canAnswerAccess),
            noticeRow !== null && usageRow(h, m, noticeRow, UsageSectionMessage.PressedRow()),
            groups.map((group) =>
              limitGroupView(
                h,
                m,
                group,
                !(collapsed[group.key] ?? group.closedByDefault),
                model.display.showUsed,
                groupKeys,
              ),
            ),
          ),
        context !== null &&
          section(
            "context",
            m(msg("Context window")),
            true,
            usageRow(h, m, context, UsageSectionMessage.PressedRow()),
          ),
        accessPrompt !== null &&
          model.accessOpen &&
          UsageAccessDialog(h, {
            m,
            prompts: [accessPrompt],
            contexts: { [props.environmentId]: { providers: model.providers } },
            declined: model.accessDeclined,
            saving: h.isRunning(SaveUsageAccess),
            onToggle: (key, checked) => UsageSectionMessage.ToggledAccess({ key, checked }),
            onAnswer: (allow) => UsageSectionMessage.PressedAnswerAccess({ allow }),
            onClose: () => UsageSectionMessage.RequestedCloseAccess(),
          }),
      );
    },
  })
  .pipe(Component.provide([SaveUsageAccess.layer, ReadNow.layer]));
