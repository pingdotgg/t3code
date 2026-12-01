import { Command, Component, Router, Subscription, UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  EnvironmentId,
  ProviderInstanceId,
  ServerProviders,
  TimestampFormat,
  UsageLimitSourceSnapshots,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { formatUpcomingTimestamp } from "../../../lib/time.ts";
import { AppRoute } from "../../../routes.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import * as WorkflowsApi from "../../../services/WorkflowsApi.ts";
import { Button, Toast, Tooltip } from "../../../ui/index.ts";
import {
  SaveUsageAccess,
  UsageAccessDialog,
  usageAccessAnswers,
  type UsageAccessPrompt,
} from "../../usage/UsageAccess.ts";
import { SECTION, SECTION_RULE } from "../detailsStyles.ts";
import { ContextWindow } from "../detailsData.ts";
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
  ReceivedConfig: {
    providers: ServerProviders,
    sources: UsageLimitSourceSnapshots,
    nowMs: Schema.Number,
  },
  ReceivedTimestampFormat: { format: TimestampFormat },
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

type Tone = "error" | "warning" | null;
const limitTone = (left: number): Tone => (left <= 10 ? "error" : left <= 20 ? "warning" : null);

interface Row {
  readonly key: string;
  readonly label: string;
  /** Bar fill from 0 to 100; null hides the bar. */
  readonly fill: number | null;
  readonly tone: Tone;
  readonly tick: number | null;
  readonly value: string;
  readonly ariaValue: string;
  readonly tooltip: ReadonlyArray<string>;
  readonly muted: boolean;
  readonly opensUsage: boolean;
}

function usageRow(h: H, m: MFunctionType, row: Row) {
  const label = m(msg("{label}: {value}", { label: row.label, value: row.ariaValue }));
  const content = [
    h.span
      .class("max-w-28 truncate text-muted-foreground group-hover:text-foreground")
      .children(row.label),
    row.fill !== null &&
      h.span
        .class("relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20")
        .children(
          row.fill > 0 &&
            h.span
              .class(
                "absolute inset-y-0 left-0 rounded-full",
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
        "text-end font-medium tabular-nums",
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
    label: h.div.class("flex flex-col gap-0.5").children(
      lines.map((line, index) =>
        h.span
          .key(String(index))
          .class(index === 0 ? "text-foreground" : "text-muted-foreground")
          .children(line),
      ),
    ),
    render: (trigger) =>
      row.opensUsage
        ? trigger(h.button)
            .attr("type", "button")
            .attr("aria-label", label)
            .class(...rowClass)
            .on("click", () => UsageSectionMessage.PressedRow())
            .children(...content)
        : trigger(h.div)
            .attr("tabindex", "0")
            .attr("aria-label", label)
            .class(...rowClass)
            .children(...content),
  });
}

function limitRow(
  m: MFunctionType,
  window: ServerProviderUsageWindow,
  now: number,
  format: TimestampFormat,
  key: string,
  accountLabel?: string,
): Row {
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  return {
    key,
    label: window.label,
    fill: left,
    tone: limitTone(left),
    tick: timeLeft,
    value: `${left}%`,
    ariaValue: m(msg("{left}% left", { left })),
    muted: false,
    opensUsage: true,
    tooltip: [
      m(msg("{label}: {left}% left", { label: window.label, left })),
      ...(accountLabel ? [accountLabel] : []),
      ...(pace && timeLeft !== null
        ? [`${m(PACE_LABEL[pace])} · ${m(msg("{timeLeft}% of the window left", { timeLeft }))}`]
        : []),
      ...(window.resetsAt && resetsAt > now
        ? [
            m(
              msg("Resets in {duration} · {time}", {
                duration: formatDuration(resetsAt - now, m),
                time: formatUpcomingTimestamp(window.resetsAt, format, now, undefined, m),
              }),
            ),
          ]
        : []),
    ],
  };
}

function poolRow(
  m: MFunctionType,
  window: LimitPoolWindow,
  now: number,
  format: TimestampFormat,
): Row {
  const left = window.remainingPercent;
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
    fill: left,
    tone: limitTone(left),
    tick: null,
    value: `${left}%`,
    ariaValue: m(msg("{left}% left", { left })),
    muted: false,
    opensUsage: true,
    tooltip: [
      accounts > 1
        ? m(
            msg("{label}: {left}% left across {accounts} accounts", {
              label: window.label,
              left,
              accounts,
            }),
          )
        : m(msg("{label}: {left}% left", { label: window.label, left })),
      ...(window.pace ? [m(PACE_LABEL[window.pace])] : []),
      ...(next && reset
        ? [
            accounts > 1
              ? m(
                  msg("+{percent}% in {duration} · {time}", {
                    percent: next.restoresPercent,
                    ...reset,
                  }),
                )
              : m(msg("Resets in {duration} · {time}", reset)),
          ]
        : []),
      ...(sources.length > 0 ? [m(msg("From {sources}", { sources: sources.join(", ") }))] : []),
    ],
  };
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
const accessRow = (h: H, m: MFunctionType, canAnswer: boolean) =>
  h.div
    .key("usage-access")
    .class("col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5")
    .children(
      h.span
        .class("text-muted-foreground")
        .children(m(msg("Limits", { $context: "usage limits row label" }))),
      h.span.class("col-span-2 text-end").children(
        canAnswer
          ? Button(h, {
              size: "micro",
              variant: "outline",
              onPress: UsageSectionMessage.PressedSetUpAccess(),
            }).children(m(msg("Set up", { $context: "allow reading an agent's usage limits" })))
          : h.span.class("text-muted-foreground").children(m(msg("Unavailable"))),
      ),
    );

function contextRow(m: MFunctionType, locale: string | undefined, usage: ContextWindow): Row {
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
  const usedTokens = formatContextWindowTokens(usage.usedTokens);
  return {
    key: "context",
    label: m(msg("Context", { $context: "context window row label" })),
    fill: used,
    tone: used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null,
    tick,
    muted: true,
    opensUsage: false,
    value:
      maxTokens !== null ? `${usedTokens} / ${formatContextWindowTokens(maxTokens)}` : usedTokens,
    ariaValue:
      used !== null
        ? m(msg("{used}% used", { used }))
        : m(msg("{usedTokens} tokens used", { usedTokens })),
    tooltip: [
      used !== null
        ? m(msg("Context: {used}% used", { used }))
        : m(msg("Context: {usedTokens} tokens used", { usedTokens })),
      ...(maxTokens !== null
        ? [
            m(
              msg("{used} of {max} tokens", {
                used: usage.usedTokens.toLocaleString(locale),
                max: maxTokens.toLocaleString(locale),
              }),
            ),
          ]
        : []),
      ...(threshold !== null && threshold > 0
        ? [
            m(
              msg("Compacts automatically at about {tokens} tokens.", {
                tokens: threshold.toLocaleString(locale),
              }),
            ),
          ]
        : []),
    ],
  };
}

export const UsageSection = Html.component({
  name: "ThreadDetailsUsage",
  props: UsageSectionProps,
  model: Schema.Struct({
    providers: ServerProviders,
    sources: UsageLimitSourceSnapshots,
    nowMs: Schema.Number,
    timestampFormat: TimestampFormat,
    canAnswerAccess: Schema.Boolean,
    accessOpen: Schema.Boolean,
    accessDeclined: Schema.Array(Schema.String),
  }),
  message: UsageSectionMessage,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({
      providers: [],
      sources: [],
      nowMs: 0,
      timestampFormat: "locale",
      canAnswerAccess: false,
      accessOpen: false,
      accessDeclined: [],
    }),
    update: {
      ReceivedConfig: ($, { providers, sources, nowMs }) => $.evolve({ providers, sources, nowMs }),
      ReceivedTimestampFormat: ($, { format }) => $.evolve({ timestampFormat: format }),
      PressedRow: ($) => $.run(Router.push(AppRoute, AppRoute.Usage()).pipe(Command.asNoop)),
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
        const prompt = accessPromptOf($.props, $.model.providers);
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
                title: messagesFor($.reads.i18n?.locale)(msg("Could not save usage access")),
                description: error,
              }),
            ),
    },
    subscriptions: ({ props }) => [
      props.showUsage &&
        Subscription.make(
          "usage-config",
          Stream.unwrap(
            Effect.map(ServerConfig.ServerConfig, (server) =>
              server.config.pipe(
                ServerConfig.selectConfig(["providers", "usageLimitSources"], (config) =>
                  UsageSectionMessage.ReceivedConfig({
                    providers: config.providers,
                    sources: config.usageLimitSources ?? [],
                    nowMs: Date.now(),
                  }),
                ),
              ),
            ),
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
      props.showUsage &&
        Subscription.make(
          "usage-timestamp-format",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
              core.clientSettings.pipe(
                Stream.map((settings) => settings.timestampFormat),
                Stream.changes,
                Stream.map((format) => UsageSectionMessage.ReceivedTimestampFormat({ format })),
              ),
            ),
          ),
        ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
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
          ? resolved.windows.map((window) => poolRow(m, window, now, model.timestampFormat))
          : accessPrompt !== null
            ? []
            : resolved !== null && (quotas.length === 0 || limitsNotice(resolved.limits) === null)
              ? limitsNotice(resolved.limits, m) !== null
                ? [
                    {
                      key: "notice",
                      label: m(msg("Limits", { $context: "usage limits row label" })),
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
                    limitRow(m, window, now, model.timestampFormat, window.id),
                  )
              : [];
      const rows = [
        ...limitRows,
        ...quotas.map(({ key, accountLabel, window }) =>
          limitRow(m, window, now, model.timestampFormat, key, accountLabel),
        ),
      ];
      const context =
        props.showContext && props.context !== null
          ? contextRow(m, h.reads.i18n?.locale, props.context)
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
          .class(SECTION, SECTION_RULE)
          .children(
            h.div.class("grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs").children(
              lead,
              list.map((row) => usageRow(h, m, row)),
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
  .pipe(Component.provide(SaveUsageAccess.layer));
