import { Command, Component, Router, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  EnvironmentId,
  ProviderInstanceId,
  ServerProviders,
  TimestampFormat,
  type ServerConfig as ServerConfigSchema,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  type LimitPace,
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
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { DEFAULT_USAGE_PREFERENCES, usagePreferences } from "../../../domain/usage/usageModel.ts";
import { I18n } from "../../../i18n/I18n.ts";
import { localeOf, messagesFor } from "../../../i18n/messages.ts";
import { formatUpcomingTimestamp } from "../../../lib/time.ts";
import { AppRoute } from "../../../routes.ts";
import { LiveClientSettings } from "../../../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../../../queries/LiveServerConfig.ts";
import * as WorkflowsApi from "../../../services/WorkflowsApi.ts";
import { Button, Toast, Tooltip } from "../../../ui/index.ts";
import {
  SaveUsageAccess,
  UsageAccessDialog,
  usageAccessAnswers,
  type UsageAccessPrompt,
} from "../../usage/UsageAccess.ts";
import { SECTION, SECTION_RULE } from "../detailsStyles.ts";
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

const UsageSectionMessage = UiSchema.TaggedEnum({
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
});
type UsageSectionMessage = typeof UsageSectionMessage.Type;
type H = Html.H<UsageSectionMessage>;

export type Tone = "error" | "warning" | null;
const limitTone = (left: number): Tone => (left <= 10 ? "error" : left <= 20 ? "warning" : null);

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
                h.span
                  .class("flex min-w-0 items-baseline gap-1.5")
                  .children(
                    h.span.class("truncate text-foreground").children(disk.name),
                    disk.t3 &&
                      h.span.class("shrink-0 text-3xs text-muted-foreground").children("T3"),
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
  const label = m(msg`${{ label: row.label }}: ${{ value: row.ariaValue }}`);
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

function limitRow(
  m: M,
  window: ServerProviderUsageWindow,
  now: number,
  display: UsageDisplay,
  key: string,
  accountLabel?: string,
): Row {
  const format = display.timestampFormat;
  const showUsed = display.showUsed;
  const left = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return {
    key,
    label: window.label,
    fill: displayed,
    tone: limitTone(left),
    tick: timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
    value: `${displayed}%`,
    ariaValue: showUsed ? m(msg`${{ used: displayed }}% used`) : m(msg`${{ left }}% left`),
    muted: false,
    opensUsage: true,
    tooltip: [
      showUsed
        ? m(msg`${{ label: window.label }}: ${{ used: displayed }}% used`)
        : m(msg`${{ label: window.label }}: ${{ left }}% left`),
      ...(accountLabel ? [accountLabel] : []),
      ...(pace && timeLeft !== null
        ? [`${m(PACE_LABEL[pace])} · ${m(msg`${{ timeLeft }}% of the window left`)}`]
        : []),
      ...(window.resetsAt && resetsAt > now
        ? [
            m(
              msg`Resets in ${{ duration: formatDuration(resetsAt - now, m) }} · ${{ time: formatUpcomingTimestamp(window.resetsAt, format, now, undefined, m) }}`,
            ),
          ]
        : []),
    ],
  };
}

/** apps/web limitReading's weekly accounts: a weekly pool's accounts that report a window. */
function weeklyMembers(window: LimitPoolWindow) {
  return window.kind === "weekly" && window.columns.length > 1
    ? window.columns.flatMap((column) => (column.window === null ? [] : [column]))
    : null;
}

function poolRow(m: M, window: LimitPoolWindow, now: number, display: UsageDisplay): Row {
  const format = display.timestampFormat;
  const showUsed = display.showUsed;
  const members = weeklyMembers(window);
  // The Usage page weights some plans by capacity. Here each reporting account counts once.
  const left =
    members === null || members.length === 0
      ? window.remainingPercent
      : Math.round(
          100 -
            members.reduce((sum, member) => sum + member.window.usedPercent, 0) / members.length,
        );
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const accounts = window.members.length;
  const from = poolSources(window);
  const sources = [...from.hubs, ...(from.signedIn ? [m(msg("Signed-in accounts"))] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, format, now, undefined, m),
        }
      : null;
  return {
    key: window.id,
    label: window.label,
    fill: displayed,
    tone: limitTone(left),
    tick: null,
    value: `${displayed}%`,
    ariaValue: showUsed ? m(msg`${{ used: displayed }}% used`) : m(msg`${{ left }}% left`),
    muted: false,
    opensUsage: true,
    tooltip: [
      showUsed
        ? accounts > 1
          ? m(
              msg`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`,
            )
          : m(msg`${{ label: window.label }}: ${{ used: displayed }}% used`)
        : accounts > 1
          ? m(msg`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`)
          : m(msg`${{ label: window.label }}: ${{ left }}% left`),
      ...(window.pace ? [m(PACE_LABEL[window.pace])] : []),
      ...(next && reset
        ? [
            accounts > 1
              ? m(
                  msg`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`,
                )
              : m(msg`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`),
          ]
        : []),
      ...(sources.length > 0 ? [m(msg`From ${{ sources: sources.join(", ") }}`)] : []),
    ],
  };
}

/**
 * A pool window's rows: its balance, then for a weekly pool of several accounts each account's own
 * balance, as apps/web's expanded provider row lists them.
 */
export function poolRows(
  m: M,
  window: LimitPoolWindow,
  now: number,
  display: UsageDisplay,
): ReadonlyArray<Row> {
  return [
    poolRow(m, window, now, display),
    ...(weeklyMembers(window) ?? []).map((member) => {
      const name = member.account.displayName ?? member.account.email ?? null;
      const row = limitRow(
        m,
        member.window,
        now,
        display,
        JSON.stringify([window.id, member.account.key]),
        name ?? undefined,
      );
      return name === null ? row : { ...row, label: name };
    }),
  ];
}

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
  return {
    key: "context",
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

class ReadNow extends Command.Service<ReadNow>()("t3/thread/details/ReadNow", {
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
  reads: { i18n: I18n },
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
      const limitRows: ReadonlyArray<Row> =
        resolved?.kind === "pool"
          ? resolved.windows.flatMap((window) => poolRows(m, window, now, model.display))
          : accessPrompt !== null
            ? []
            : resolved !== null && (quotas.length === 0 || limitsNotice(resolved.limits) === null)
              ? limitsNotice(resolved.limits, m) !== null
                ? [
                    {
                      key: "notice",
                      label: m(msg({ context: "usage limits row label" })`Limits`),
                      fill: null,
                      tone: null,
                      tick: null,
                      value: m(msg("Unavailable")),
                      ariaValue: m(msg("Unavailable")),
                      tooltip: [limitsNotice(resolved.limits, m) ?? ""],
                      muted: false,
                      opensUsage: true,
                    },
                  ]
                : resolved.limits.windows.map((window) =>
                    limitRow(m, window, now, model.display, window.id),
                  )
              : [];
      const rows = [
        ...limitRows,
        ...quotas.map(({ key, accountLabel, window }) =>
          limitRow(m, window, now, model.display, key, accountLabel),
        ),
      ];
      const context =
        props.showContext && props.context !== null
          ? contextRow(m, h.reads.i18n.locale, props.context)
          : null;
      const section = (
        id: string,
        title: string,
        list: ReadonlyArray<Row>,
        lead: View.Input<UsageSectionMessage> = null,
      ) =>
        h.section
          .key(id)
          .attr("aria-label", title)
          .attr("data-thread-details-compact-rows", "")
          .class(SECTION, SECTION_RULE)
          .children(
            h.div.class("grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs").children(
              lead,
              list.map((row) => usageRow(h, m, row, UsageSectionMessage.PressedRow())),
            ),
          );
      return h.div.class("contents").children(
        (accessPrompt !== null || rows.length > 0) &&
          section(
            "usage",
            m(msg("Usage limits")),
            rows,
            accessPrompt === null ? null : accessRow(h, m, model.canAnswerAccess),
          ),
        context !== null && section("context", m(msg("Context window")), [context]),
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
