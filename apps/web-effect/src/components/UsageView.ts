import { Command, Component, Subscription } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";
import { unansweredUsageAccessRequests } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { mergeAnsweredUsage } from "@t3tools/client-runtime/state/usage-selection";
import {
  usageEnvironmentProgress,
  usageLoadingState,
  updatingProvidersLabel,
} from "@t3tools/client-runtime/state/usage-progress";
import {
  EnvironmentId,
  ProviderConsumeResetCreditInput,
  USAGE_CONTRACT_VERSION,
  UsageModelPriceOverride,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { formatDateTimeShort, formatDayShort, makeWindow } from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { isCompatibleUsageContractVersion } from "@t3tools/shared/usageMerge";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import { RefreshCw, X } from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import { resolveShortcutCommand } from "../lib/keybindings.ts";
import { resolveHour12 } from "../lib/time.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as WorkflowsApi from "../services/WorkflowsApi.ts";
import { Button, LucideIcon, ScrollArea, Select, Toast } from "../ui/index.ts";
import { SegmentedControl } from "../ui/ToggleGroup.ts";
import {
  ALL_ENVIRONMENTS,
  EnvironmentFilter,
  MODEL_PRICES,
  ProviderFilter,
} from "./usage/UsageFilters.ts";
import {
  SaveUsageAccess,
  UsageAccessQuestion,
  usageAccessAnswers,
  type UsageAccessPrompt,
} from "./usage/UsageAccess.ts";
import { usageErrorText } from "../services/UsageApi.ts";
import { limitPresentations, ResetCreditDialog, UsageLimits } from "./usage/UsageLimits.ts";
import {
  DEFAULT_USAGE_PREFERENCES,
  selectedKeys,
  usagePreferences,
  UsageEvents,
  UsageMessage,
  UsageMetric,
  UsageModel,
  UsageProps,
  UsageWindowDays,
  PriceTarget,
  type PriceDialog,
} from "../domain/usage/usageModel.ts";
import { UsageModelDialog } from "./usage/UsageModelDialog.ts";
import { SEGMENTED_CLASS, UsageOverview, UsageSkeleton } from "./usage/UsageOverview.ts";
import { UsagePriceDialog } from "./usage/UsagePriceDialog.ts";
import {
  emptyPriceRow,
  mergedPriceRows,
  rowsForSource,
  USAGE_PRICE_FIELDS,
  usagePricePatch,
  usagePriceRowsChanged,
} from "../domain/usage/usagePrices.ts";
import {
  METRIC_OPTIONS,
  PROVIDER_ORDER,
  PROVIDER_PRESENTATION,
  WINDOW_OPTIONS,
} from "./usage/usagePresentation.ts";
import { Breadcrumb, BreadcrumbItem, BreadcrumbSeparator } from "./workflows/breadcrumb.ts";

export { UsageEvents, UsageMessage, UsageModel, UsageProps } from "../domain/usage/usageModel.ts";

const OUTCOME_TEXT: Record<string, string> = {
  reset: msg("Reset applied. Your windows have cleared."),
  nothingToReset: msg("Nothing to reset right now."),
  noCredit: msg("No reset credit left."),
  alreadyRedeemed: msg("That credit was already redeemed."),
};

class FetchUsageEnvironment extends Command.Service<FetchUsageEnvironment>()(
  "usage/FetchUsageEnvironment",
  { args: {}, success: Schema.Union([UsageMessage, Component.Noop]) },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) => () =>
        api.usage.environment.pipe(
          Effect.match({
            onSuccess: (environment) => UsageMessage.SucceededFetchEnvironment({ environment }),
            onFailure: () => Component.noop,
          }),
        ),
    ),
  );
}

/** Runs `effect` against `environmentId`'s services; the primary's are the component's own. */
const inEnvironmentEffect =
  (environmentId: EnvironmentId) =>
  <A, E>(effect: Effect.Effect<A, E, WorkflowsApi.WorkflowsApi>) =>
    Effect.gen(function* () {
      const services = yield* EnvironmentServices.EnvironmentServices;
      return environmentId === (yield* services.primaryId)
        ? yield* effect
        : yield* effect.pipe(Effect.provide(services.get(environmentId)));
    });

class SaveUsagePrices extends Command.Service<SaveUsagePrices>()("usage/SaveUsagePrices", {
  args: {
    environmentId: EnvironmentId,
    usagePriceOverrides: Schema.Record(Schema.String, Schema.NullOr(UsageModelPriceOverride)),
    usageModelAliases: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
  success: UsageMessage,
  mode: "concurrent",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        WorkflowsApi.WorkflowsApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId, usagePriceOverrides, usageModelAliases }) =>
        WorkflowsApi.WorkflowsApi.pipe(
          Effect.flatMap((api) => api.usage.savePrices({ usagePriceOverrides, usageModelAliases })),
          inEnvironmentEffect(environmentId),
          Effect.provideContext(context),
          Effect.match({
            onSuccess: () => UsageMessage.SucceededSavePrices({ environmentId }),
            onFailure: (error) =>
              UsageMessage.FailedSavePrices({ environmentId, message: usageErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * One environment's saved prices for the prices dialog, and apps/web's status for it: offline,
 * not loaded, or read-only when the session may not write its settings.
 */
class LoadPriceTarget extends Command.Service<LoadPriceTarget>()("usage/LoadPriceTarget", {
  args: {
    environmentId: EnvironmentId,
    label: Schema.String,
    locale: Schema.optional(Schema.String),
  },
  success: UsageMessage,
  mode: "concurrent",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        WorkflowsApi.WorkflowsApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId, label, locale }) => {
        const m = messagesFor(locale);
        const loaded = (
          prices: PriceTarget["prices"],
          aliases: PriceTarget["aliases"],
          unavailable: string | null,
        ) =>
          UsageMessage.LoadedPriceTarget({
            target: { environmentId, label, prices, aliases, unavailable },
          });
        return WorkflowsApi.WorkflowsApi.pipe(
          Effect.flatMap((api) =>
            Effect.flatMap(api.usage.priceAccess, (access) =>
              access === "offline"
                ? Effect.succeed(loaded(null, {}, m(msg("Offline"))))
                : api.usage.environment.pipe(
                    Effect.match({
                      onSuccess: (environment) =>
                        loaded(
                          environment.prices,
                          environment.aliases,
                          access === "denied" ? m(msg("Read-only access")) : null,
                        ),
                      onFailure: () => loaded(null, {}, m(msg("Prices not loaded"))),
                    }),
                  ),
            ),
          ),
          inEnvironmentEffect(environmentId),
          Effect.provideContext(context),
        );
      };
    }),
  );
}

class RedeemResetCredit extends Command.Service<RedeemResetCredit>()("usage/RedeemResetCredit", {
  args: {
    account: Schema.String,
    input: ProviderConsumeResetCreditInput,
    locale: Schema.optional(Schema.String),
  },
  success: UsageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(WorkflowsApi.WorkflowsApi, (api) => ({ account, input, locale }) => {
      const m = messagesFor(locale);
      return api.usage.consumeResetCredit(input).pipe(
        Effect.match({
          onSuccess: (result) => {
            const outcome = OUTCOME_TEXT[result.outcome];
            return UsageMessage.CompletedRedeemCredit({
              account,
              status: result.warning ?? (outcome === undefined ? result.outcome : m(outcome)),
            });
          },
          onFailure: (error) =>
            UsageMessage.CompletedRedeemCredit({
              account,
              status: usageErrorText(error) || m(msg("Could not use the reset credit.")),
            }),
        }),
      );
    }),
  );
}

/** A window's summaries: a kept or saved answer first, then fresher ones as they arrive. */
const usageSummaryStream = (key: EnvironmentId, days: number, fresh: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const api = yield* WorkflowsApi.WorkflowsApi;
      const window = yield* Effect.sync(() =>
        makeWindow(days, undefined, days === 1 ? "hour" : "day"),
      );
      return api.usage.summary(window, fresh).pipe(
        Stream.map((summary) => UsageMessage.LoadedSummary({ key, summary, window })),
        Stream.prepend([UsageMessage.StartedSummary({ key })]),
        Stream.catch((error) =>
          Stream.make(UsageMessage.FailedSummary({ key, message: usageErrorText(error), window })),
        ),
        // apps/web's query stops waiting here even when a slow source still reports refreshing.
        Stream.concat(Stream.make(UsageMessage.SettledSummary({ key }))),
      );
    }),
  );

/**
 * One environment's providers for the Limits tab, live; `refresh` re-reads them on the server
 * first. Only the first answer moves the clock, as apps/web's limitsNow avoids ticking repaints.
 */
const limitSourceStream = (key: EnvironmentId, refresh: boolean) =>
  Stream.unwrap(
    Effect.map(WorkflowsApi.WorkflowsApi, (api) =>
      api.usage.limitSource(refresh).pipe(
        Stream.zipWithIndex,
        Stream.mapEffect(([source, index]) =>
          Effect.map(Clock.currentTimeMillis, (now) =>
            UsageMessage.LoadedLimits({ key, source, now: index === 0 ? now : null }),
          ),
        ),
        Stream.catch((error) =>
          Stream.fromEffect(
            Effect.map(Clock.currentTimeMillis, (now) =>
              UsageMessage.FailedLimits({ key, message: usageErrorText(error), now }),
            ),
          ),
        ),
      ),
    ),
  );

const accessStream = (key: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(WorkflowsApi.WorkflowsApi, (api) =>
      api.usage.accessContext.pipe(
        Stream.map((context) => UsageMessage.LoadedAccess({ key, context })),
      ),
    ),
  );

/** The agents still waiting for a usage access answer that this session may save. */
const accessPromptsOf = (
  model: UsageModel,
  keys: ReadonlyArray<EnvironmentId>,
  labelOf: (key: EnvironmentId) => string,
): ReadonlyArray<UsageAccessPrompt> =>
  keys.flatMap((key) => {
    const context = model.access[key];
    return unansweredUsageAccessRequests({
      canAnswer: context?.canAnswer === true,
      summary: model.answers[key]?.summary ?? null,
      config: context ?? null,
    }).map((request) => ({
      environmentId: key,
      environmentLabel: labelOf(key),
      instanceId: request.instanceId,
      driver: request.driver,
    }));
  });

const environmentLabelOf =
  (props: UsageProps, model: UsageModel, fallback: string) => (key: EnvironmentId) =>
    (props.environments ?? []).find((env) => env.environmentId === key)?.label ??
    model.environment?.label ??
    fallback;

const inEnvironment = <A, E>(
  key: EnvironmentId,
  stream: Stream.Stream<A, E, WorkflowsApi.WorkflowsApi>,
): Stream.Stream<A, E, WorkflowsApi.WorkflowsApi | EnvironmentServices.EnvironmentServices> =>
  stream.pipe(EnvironmentServices.streamInEnvironment(key));

const SHORTCUT_COMMANDS = new Set<string>([
  ...METRIC_OPTIONS.map((option) => option.command),
  ...WINDOW_OPTIONS.map((option) => option.command),
  "usage.open",
]);

const PRICE_FIELD_KEYS = new Set<string>([
  "model",
  "alias",
  ...USAGE_PRICE_FIELDS.map((field) => field.key),
]);

const pricedTargets = (dialog: PriceDialog) =>
  dialog.selectedIds === null
    ? dialog.targets
    : dialog.targets.filter((target) => dialog.selectedIds!.includes(target.environmentId));

const savedDialogRows = (dialog: PriceDialog) => mergedPriceRows(pricedTargets(dialog));

const priceDialogChanged = (dialog: PriceDialog) =>
  usagePriceRowsChanged(dialog.rows, savedDialogRows(dialog));

/** The rows the selected environments hold, plus a new row for the model it opened for. */
const withSavedRows = (dialog: PriceDialog): PriceDialog => {
  const rows = savedDialogRows(dialog);
  const model = dialog.initialModel;
  return {
    ...dialog,
    error: null,
    rows:
      model === null || rows.some((row) => row.model === model)
        ? rows
        : [...rows, emptyPriceRow("new-0", model)],
  };
};

/** apps/web's UsagePriceOverrides opens on the page's environments and loads each one's prices. */
const openPriceDialog = (
  props: UsageProps,
  model: UsageModel,
  locale: string | undefined,
  initialModel?: string,
) => {
  const resolve = messagesFor(locale);
  const choices =
    (props.environments ?? []).length > 0
      ? (props.environments ?? [])
      : [
          {
            environmentId: props.primaryEnvironmentId,
            label: model.environment?.label ?? resolve(msg("This environment")),
          },
        ];
  // Known prices still wait on the session's permissions, as apps/web's do.
  const targets: ReadonlyArray<PriceTarget> = choices.map((choice) =>
    model.environment?.environmentId === choice.environmentId
      ? {
          ...choice,
          prices: model.environment.prices,
          aliases: model.environment.aliases,
          unavailable: resolve(msg("Checking permissions…")),
        }
      : { ...choice, prices: null, aliases: {}, unavailable: resolve(msg("Prices not loaded")) },
  );
  const chosen = props.selectedEnvironmentIds;
  const dialog = withSavedRows({
    rows: [],
    error: null,
    nextId: 1,
    initialModel: initialModel ?? null,
    targets,
    selectedIds:
      chosen == null
        ? null
        : chosen.filter((id) => targets.some((target) => target.environmentId === id)),
    applyMenuOpen: false,
    results: [],
  });
  return {
    dialog,
    loads: choices.map((choice) => LoadPriceTarget.make({ ...choice, locale })),
  };
};

const decodeDays = Schema.decodeUnknownOption(UsageWindowDays);
const decodeMetric = Schema.decodeUnknownOption(UsageMetric);

const periodOfCommand = (command: string) =>
  WINDOW_OPTIONS.find((option) => option.command === command)?.days;

const UsageViewBase = Html.component({
  name: "UsageView",
  props: UsageProps,
  model: UsageModel,
  message: UsageMessage,
  events: UsageEvents,
  reads: { i18n: { owner: I18n, optional: true } },
  restore: (model) => ({
    ...model,
    providerMenuOpen: false,
    environmentMenuOpen: false,
    headerSelect: null,
    openSegment: null,
    confirmingCredit: null,
  }),
})
  .make({
    init: ($) => {
      const preferences = usagePreferences.readOr(DEFAULT_USAGE_PREFERENCES);
      return $.set({
        days: preferences.windowDays,
        metric: preferences.metric,
        hiddenProviders: preferences.hiddenProviders ?? [],
        providerMenuOpen: false,
        environmentMenuOpen: false,
        headerSelect: null,
        breakdown: "model",
        selectedModel: null,
        environment: null,
        timestampFormat: "locale",
        refreshes: 0,
        window: null,
        answers: {},
        limitsRefreshes: preferences.metric === "limits" ? 1 : 0,
        limits: {},
        limitsNow: 0,
        openSegment: null,
        priceDialog: null,
        confirmingCredit: null,
        creditStatus: null,
        access: {},
        accessDeclined: [],
      }).run(FetchUsageEnvironment.make({}));
    },
    update: {
      PickedPeriod: ($, { days }) =>
        days === $.model.days
          ? $.model
          : $.evolve({ days, headerSelect: null }).run(
              usagePreferences.save({
                metric: $.model.metric,
                windowDays: days,
                hiddenProviders: $.model.hiddenProviders,
              }),
            ),
      PickedMetric: ($, { metric }) =>
        metric === $.model.metric
          ? $.evolve({ headerSelect: null })
          : $.evolve({
              metric,
              headerSelect: null,
              // apps/web reads every provider's limits again when the tab first opens.
              limitsRefreshes: (count) =>
                metric === "limits" && Object.keys($.model.limits).length === 0 ? count + 1 : count,
            }).run(
              usagePreferences.save({
                metric,
                windowDays: $.model.days,
                hiddenProviders: $.model.hiddenProviders,
              }),
            ),
      RequestedOpenHeaderSelect: ($, { select }) => $.evolve({ headerSelect: select }),
      RequestedCloseHeaderSelect: ($) => $.evolve({ headerSelect: null }),
      RequestedOpenProviderMenu: ($) => $.evolve({ providerMenuOpen: true }),
      RequestedCloseProviderMenu: ($) => $.evolve({ providerMenuOpen: false }),
      PickedProviderMenuItem: ($, { value }) => {
        const hidden = new Set($.model.hiddenProviders);
        const next: ReadonlyArray<UsageProviderKind> =
          value === "all"
            ? hidden.size === 0
              ? PROVIDER_ORDER
              : []
            : PROVIDER_ORDER.filter((provider) =>
                provider === value ? !hidden.has(provider) : hidden.has(provider),
              );
        return $.evolve({ hiddenProviders: next }).run(
          usagePreferences.save({
            metric: $.model.metric,
            windowDays: $.model.days,
            hiddenProviders: next,
          }),
        );
      },
      RequestedOpenEnvironmentMenu: ($) => $.evolve({ environmentMenuOpen: true }),
      RequestedCloseEnvironmentMenu: ($) => $.evolve({ environmentMenuOpen: false }),
      PickedEnvironmentMenuItem: ($, { value }) => {
        if (value === MODEL_PRICES) {
          const { dialog, loads } = openPriceDialog($.props, $.model, $.reads.i18n?.locale);
          return $.evolve({ environmentMenuOpen: false, priceDialog: dialog }).run(...loads);
        }
        if (value === ALL_ENVIRONMENTS) {
          return $.emit(
            UsageEvents.RequestedEnvironments({
              environmentIds: $.props.selectedEnvironmentIds == null ? [] : null,
            }),
          );
        }
        const all = ($.props.environments ?? []).map((env) => env.environmentId);
        const picked = all.find((environmentId) => environmentId === value);
        if (picked === undefined) return $;
        const current = selectedKeys($.props);
        const next = current.includes(picked)
          ? current.filter((key) => key !== picked)
          : [...current, picked];
        // Ticking every environment is "All environments" again, as in apps/web's filter.
        return $.emit(
          UsageEvents.RequestedEnvironments({
            environmentIds: all.every((key) => next.includes(key)) ? null : next,
          }),
        );
      },
      PickedBreakdown: ($, { breakdown }) => $.evolve({ breakdown }),
      PressedModel: ($, { key }) => $.evolve({ selectedModel: key }),
      RequestedCloseModelDialog: ($) => $.evolve({ selectedModel: null }),
      PressedRefresh: ($) =>
        $.model.metric === "limits"
          ? $.evolve({ limitsRefreshes: (count) => count + 1 })
          : $.evolve({ refreshes: (count) => count + 1 }),
      PressedClose: ($) => $.emit(UsageEvents.RequestedClose()),
      PressedShortcut: ($, { command }) => {
        if (command === "usage.open") return $.emit(UsageEvents.RequestedClose());
        const metric = METRIC_OPTIONS.find((option) => option.command === command)?.value;
        if (metric !== undefined) {
          return metric === $.model.metric
            ? $.model
            : $.evolve({
                metric,
                limitsRefreshes: (count) =>
                  metric === "limits" && Object.keys($.model.limits).length === 0
                    ? count + 1
                    : count,
              }).run(
                usagePreferences.save({
                  metric,
                  windowDays: $.model.days,
                  hiddenProviders: $.model.hiddenProviders,
                }),
              );
        }
        const days = periodOfCommand(command);
        return days === undefined || $.model.metric === "limits" || days === $.model.days
          ? $.model
          : $.evolve({ days }).run(
              usagePreferences.save({
                metric: $.model.metric,
                windowDays: days,
                hiddenProviders: $.model.hiddenProviders,
              }),
            );
      },
      ChangedTimestampFormat: ($, { timestampFormat }) => $.evolve({ timestampFormat }),
      SucceededFetchEnvironment: ($, { environment }) => $.evolve({ environment }),
      LoadedSummary: ($, { key, summary, window }) =>
        $.evolve({
          window,
          answers: (answers) => ({
            ...answers,
            [key]: {
              summary,
              loading: summary.sources.some((source) => source.refreshing === true),
              error: null,
            },
          }),
        }),
      FailedSummary: ($, { key, message, window }) => {
        // A failed refresh keeps its figures; a failed new period drops the previous one's.
        const samePeriod =
          $.model.window?.sinceDay === window.sinceDay &&
          $.model.window.resolution === window.resolution;
        return $.evolve({
          answers: (answers) => ({
            ...answers,
            [key]: {
              summary: samePeriod ? (answers[key]?.summary ?? null) : null,
              loading: false,
              error: message,
            },
          }),
        });
      },
      StartedSummary: ($, { key }) => {
        const answer = $.model.answers[key];
        return answer === undefined || answer.loading
          ? $.model
          : $.evolve({
              answers: (answers) => ({ ...answers, [key]: { ...answer, loading: true } }),
            });
      },
      SettledSummary: ($, { key }) => {
        const answer = $.model.answers[key];
        return answer === undefined || !answer.loading
          ? $.model
          : $.evolve({
              answers: (answers) => ({ ...answers, [key]: { ...answer, loading: false } }),
            });
      },
      LoadedLimits: ($, { key, source, now }) =>
        $.evolve({
          limitsNow: (current) => now ?? current,
          limits: (limits) => ({ ...limits, [key]: { source, loading: false, error: null } }),
        }),
      FailedLimits: ($, { key, message, now }) =>
        $.evolve({
          limitsNow: now,
          limits: (limits) => ({
            ...limits,
            [key]: { source: limits[key]?.source ?? null, loading: false, error: message },
          }),
        }),
      RequestedOpenSegment: ($, { key }) => $.evolve({ openSegment: key }),
      RequestedCloseSegment: ($) => $.evolve({ openSegment: null }),
      PressedSetModelPrice: ($, { model }) => {
        const { dialog, loads } = openPriceDialog($.props, $.model, $.reads.i18n?.locale, model);
        return $.evolve({ selectedModel: null, priceDialog: dialog }).run(...loads);
      },
      RequestedClosePriceDialog: ($) => $.evolve({ priceDialog: null }),
      PressedDiscardPriceChanges: ($) =>
        $.evolve({
          priceDialog: (dialog) =>
            dialog === null ? null : withSavedRows({ ...dialog, results: [] }),
        }),
      RequestedOpenApplyMenu: ($) =>
        $.evolve({
          priceDialog: (dialog) => (dialog === null ? null : { ...dialog, applyMenuOpen: true }),
        }),
      RequestedCloseApplyMenu: ($) =>
        $.evolve({
          priceDialog: (dialog) => (dialog === null ? null : { ...dialog, applyMenuOpen: false }),
        }),
      PickedApplyTo: ($, { value }) => {
        const dialog = $.model.priceDialog;
        if (dialog === null || priceDialogChanged(dialog)) return $.model;
        const all = dialog.targets.map((target) => target.environmentId);
        const current = pricedTargets(dialog).map((target) => target.environmentId);
        let selectedIds: ReadonlyArray<EnvironmentId> | null;
        if (value === ALL_ENVIRONMENTS) {
          selectedIds = dialog.selectedIds === null ? [] : null;
        } else {
          const picked = all.find((id) => id === value);
          if (picked === undefined) return $.model;
          const next = current.includes(picked)
            ? current.filter((id) => id !== picked)
            : [...current, picked];
          // Ticking every environment is "All environments" again, as in apps/web.
          selectedIds = next.length === all.length ? null : next;
        }
        return $.evolve({ priceDialog: withSavedRows({ ...dialog, selectedIds, results: [] }) });
      },
      LoadedPriceTarget: ($, { target }) =>
        $.evolve({
          priceDialog: (dialog) => {
            if (dialog === null) return null;
            const next = {
              ...dialog,
              targets: dialog.targets.map((entry) =>
                entry.environmentId === target.environmentId ? target : entry,
              ),
            };
            // Unedited rows follow what the server holds, as after a save that went through.
            const settled = dialog.results.every((result) => result.status === "saved");
            return !priceDialogChanged(dialog) || (dialog.results.length > 0 && settled)
              ? withSavedRows(next)
              : next;
          },
        }),
      PressedAddPriceRow: ($) =>
        $.evolve({
          priceDialog: (dialog) =>
            dialog === null
              ? null
              : {
                  ...dialog,
                  results: [],
                  rows: [...dialog.rows, emptyPriceRow(`new-${dialog.nextId}`)],
                  nextId: dialog.nextId + 1,
                },
        }),
      PressedRemovePriceRow: ($, { id }) =>
        $.evolve({
          priceDialog: (dialog) =>
            dialog === null
              ? null
              : {
                  ...dialog,
                  results: [],
                  error: null,
                  rows: dialog.rows.flatMap((row) =>
                    row.id !== id
                      ? [row]
                      : row.original === null
                        ? []
                        : [{ ...row, removed: !row.removed }],
                  ),
                },
        }),
      UpdatedPriceField: ($, { id, field, value }) =>
        !PRICE_FIELD_KEYS.has(field)
          ? $.model
          : $.evolve({
              priceDialog: (dialog) =>
                dialog === null
                  ? null
                  : {
                      ...dialog,
                      results: [],
                      error: null,
                      rows: dialog.rows.map((row) =>
                        row.id === id
                          ? {
                              ...row,
                              [field]: value,
                              mixed: row.mixed.filter((key) => key !== field),
                            }
                          : row,
                      ),
                    },
            }),
      SubmittedPrices: ($) => {
        const dialog = $.model.priceDialog;
        if (dialog === null) return $.model;
        const resolve = messagesFor($.reads.i18n?.locale);
        const failed = dialog.results.filter((result) => result.status === "failed");
        const destinations =
          failed.length > 0
            ? dialog.targets.filter((target) =>
                failed.some((result) => result.environmentId === target.environmentId),
              )
            : pricedTargets(dialog);
        if (destinations.length === 0) return $.model;
        const plans = destinations.map((target) => ({
          target,
          patch:
            target.unavailable === null
              ? usagePricePatch(
                  rowsForSource(dialog.rows, target),
                  { label: target.label, prices: target.prices ?? {}, aliases: target.aliases },
                  resolve,
                )
              : null,
        }));
        const invalid = plans.find((plan) => plan.patch?._tag === "invalid")?.patch;
        if (invalid?._tag === "invalid") {
          return $.evolve({ priceDialog: { ...dialog, error: invalid.message } });
        }
        const results = plans.map(({ target, patch }) => ({
          environmentId: target.environmentId,
          label: target.label,
          status: patch === null ? ("failed" as const) : ("saving" as const),
          error: patch === null ? target.unavailable : null,
        }));
        const kept = dialog.results.filter(
          (result) => !results.some((next) => next.environmentId === result.environmentId),
        );
        return $.evolve({
          priceDialog: { ...dialog, error: null, results: [...kept, ...results] },
        }).run(
          ...plans.flatMap(({ target, patch }) =>
            patch?._tag === "patch"
              ? [
                  SaveUsagePrices.make({
                    environmentId: target.environmentId,
                    usagePriceOverrides: patch.usagePriceOverrides,
                    usageModelAliases: patch.usageModelAliases,
                  }),
                ]
              : [],
          ),
        );
      },
      SucceededSavePrices: ($, { environmentId }) => {
        const target = $.model.priceDialog?.targets.find(
          (entry) => entry.environmentId === environmentId,
        );
        return $.evolve({
          priceDialog: (dialog) =>
            dialog === null
              ? null
              : {
                  ...dialog,
                  results: dialog.results.map((result) =>
                    result.environmentId === environmentId
                      ? { ...result, status: "saved" as const, error: null }
                      : result,
                  ),
                },
          refreshes: (count) => count + 1,
        }).run(
          ...(target === undefined
            ? []
            : [
                LoadPriceTarget.make({
                  environmentId,
                  label: target.label,
                  locale: $.reads.i18n?.locale,
                }),
              ]),
          ...(environmentId === $.model.environment?.environmentId
            ? [FetchUsageEnvironment.make({})]
            : []),
        );
      },
      FailedSavePrices: ($, { environmentId, message }) =>
        $.evolve({
          priceDialog: (dialog) =>
            dialog === null
              ? null
              : {
                  ...dialog,
                  results: dialog.results.map((result) =>
                    result.environmentId === environmentId
                      ? { ...result, status: "failed" as const, error: message }
                      : result,
                  ),
                },
        }),
      PressedUseCredit: ($, { account, choice }) =>
        $.evolve({ openSegment: null, confirmingCredit: { account, choice } }),
      RequestedCloseCreditDialog: ($) => $.evolve({ confirmingCredit: null }),
      PressedConfirmCredit: ($) => {
        const confirming = $.model.confirmingCredit;
        return confirming === null
          ? $.model
          : $.evolve({
              confirmingCredit: null,
              creditStatus: {
                account: confirming.account,
                text: messagesFor($.reads.i18n?.locale)(msg("Using reset credit…")),
              },
            }).run(
              RedeemResetCredit.make({
                account: confirming.account,
                input: confirming.choice.input,
                locale: $.reads.i18n?.locale,
              }),
            );
      },
      CompletedRedeemCredit: ($, { account, status }) =>
        $.evolve({
          creditStatus: { account, text: status },
          limitsRefreshes: (count) => count + 1,
        }),
      LoadedAccess: ($, { key, context }) =>
        $.evolve({ access: (access) => ({ ...access, [key]: context }) }),
      ToggledAccess: ($, { key, checked }) =>
        $.evolve({
          accessDeclined: (declined) =>
            checked
              ? declined.filter((entry) => entry !== key)
              : [...declined.filter((entry) => entry !== key), key],
        }),
      PressedAnswerAccess: ($, { allow }) => {
        const m = messagesFor($.reads.i18n?.locale);
        const prompts = accessPromptsOf(
          $.model,
          selectedKeys($.props),
          environmentLabelOf($.props, $.model, m(msg("This environment"))),
        );
        return prompts.length === 0
          ? $.model
          : $.run(
              SaveUsageAccess.make({
                answers: usageAccessAnswers(prompts, $.model.accessDeclined, allow),
              }).pipe(
                Command.map((error) =>
                  error === null
                    ? UsageMessage.SucceededSaveAccess()
                    : UsageMessage.FailedSaveAccess({ message: error }),
                ),
              ),
            );
      },
      // Newly allowed agents are read only by a fresh scan.
      SucceededSaveAccess: ($) => $.evolve({ accessDeclined: [], refreshes: (count) => count + 1 }),
      FailedSaveAccess: ($, { message }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "usage-access",
            variant: "error",
            title: messagesFor($.reads.i18n?.locale)(msg("Could not save usage access")),
            description: message ?? undefined,
          }),
        ),
    },
    subscriptions: ({ model, props }) => {
      const keys = selectedKeys(props);
      return [
        Subscription.make(
          "timestamp-format",
          Stream.unwrap(
            Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
              api.clientSettings.pipe(
                Stream.map((settings) => settings.timestampFormat),
                Stream.changes,
                Stream.map((timestampFormat) =>
                  UsageMessage.ChangedTimestampFormat({ timestampFormat }),
                ),
              ),
            ),
          ),
        ),
        ...keys.map((key) =>
          Subscription.make(`usage-access:${key}`, inEnvironment(key, accessStream(key))),
        ),
        // apps/web reads the summary on every tab, so Cost and Tokens are ready when picked.
        ...keys.map((key) =>
          Subscription.make(
            `usage-summary:${key}`,
            [model.days, model.refreshes],
            ([days, refreshes]) => inEnvironment(key, usageSummaryStream(key, days, refreshes > 0)),
          ),
        ),
        ...(model.metric === "limits"
          ? keys.map((key) =>
              Subscription.make(`usage-limits:${key}`, [model.limitsRefreshes], ([refreshes]) =>
                inEnvironment(key, limitSourceStream(key, refreshes > 0)),
              ),
            )
          : []),
        HtmlSubscription.onDocument("keydown", (press) => {
          if (press.defaultPrevented || press.repeat || press.composing) return undefined;
          // A dialog, menu or popover over the page takes its own Escape and shortcuts.
          if (
            model.priceDialog !== null ||
            model.selectedModel !== null ||
            model.confirmingCredit !== null ||
            model.environmentMenuOpen ||
            model.providerMenuOpen ||
            model.headerSelect !== null ||
            model.openSegment !== null
          ) {
            return undefined;
          }
          if (press.key === "Escape") return UsageMessage.PressedClose();
          if (press.editable) return undefined;
          const command = resolveShortcutCommand(press, {
            ...(model.environment === null ? {} : { keybindings: model.environment.keybindings }),
            context: { usagePageOpen: true },
          });
          return command !== null && SHORTCUT_COMMANDS.has(command)
            ? UsageMessage.PressedShortcut({ command })
            : undefined;
        }),
      ];
    },
    view: (h, model) => {
      const locale = h.reads.i18n?.locale;
      const m = messagesFor(locale);
      const hour12 = resolveHour12(model.timestampFormat);
      const hidden = new Set<UsageProviderKind>(model.hiddenProviders);
      const showingLimits = model.metric === "limits";
      const chartMetric = model.metric === "tokens" ? "tokens" : "cost";
      const environments = h.props.environments ?? [];
      const keys = selectedKeys(h.props);
      const primaryLabel = model.environment?.label ?? m(msg("This environment"));
      const labelOf = environmentLabelOf(h.props, model, primaryLabel);
      const accessPrompts = accessPromptsOf(model, keys, labelOf);
      const statusOf = (key: EnvironmentId): EnvironmentUsageStatus => {
        const answer = model.answers[key] ?? { summary: null, loading: true, error: null };
        return {
          environmentId: key,
          label: labelOf(key),
          isPending: answer.loading,
          canReadDiagnostics: true,
          accessRequests: unansweredUsageAccessRequests({
            canAnswer: model.access[key]?.canAnswer === true,
            summary: answer.summary,
            config: model.access[key] ?? null,
          }),
          isConnected: true,
          error: answer.error,
          summary: answer.summary,
        };
      };
      const statuses = keys.map(statusOf);
      const answered = statuses.some((status) => status.summary !== null);
      const merged = answered
        ? mergeAnsweredUsage(statuses, (bucket) => !hidden.has(bucket.provider))
        : null;
      const isPartial = statuses.length > 1 && statuses.some((status) => status.isPending);
      const limitAnswers = keys.map((key) => model.limits[key]);
      const busy = showingLimits
        ? limitAnswers.some((answer) => answer === undefined || answer.loading)
        : statuses.some((status) => status.isPending);
      const window = model.window;

      const environmentRows = environments.map((env) => {
        const key = env.environmentId;
        const status = keys.includes(key) ? statusOf(key) : null;
        const progress = status === null ? null : usageEnvironmentProgress(status);
        return {
          key,
          label: env.label,
          checked: keys.includes(key),
          failed: status?.error != null,
          status:
            status === null
              ? ""
              : status.error !== null
                ? m(msg("Unavailable"))
                : status.summary !== null &&
                    !isCompatibleUsageContractVersion(
                      status.summary.contractVersion,
                      USAGE_CONTRACT_VERSION,
                    )
                  ? m(msg("Update required"))
                  : progress?.phase === "loading"
                    ? m(msg("Scanning…"))
                    : progress?.phase === "stale"
                      ? m(msg("Refreshing…"))
                      : progress?.phase === "partway"
                        ? updatingProvidersLabel(
                            progress.providers,
                            (provider) => PROVIDER_PRESENTATION[provider].label,
                            m,
                          )
                        : m(msg({ context: "environment usage status" })`Ready`),
        };
      });
      const failed = statuses.filter((status) => status.error !== null);
      const coverage = [
        ...failed.map((status) =>
          m(msg`${{ environment: status.label }}: ${{ error: status.error }}`),
        ),
        ...(merged?.contractMismatches ?? []).flatMap((mismatch) => {
          const status = statuses.find((entry) => entry.environmentId === mismatch.environmentId);
          return status === undefined
            ? []
            : [formatUsageContractMismatch(status.label, mismatch, m)];
        }),
        ...((merged?.duplicateSources.length ?? 0) > 0
          ? [
              m(
                msg`Counted once across environments sharing a transcript directory: ${{ sources: merged?.duplicateSources.join(", ") ?? "" }}`,
              ),
            ]
          : []),
      ];
      const selectedLabel =
        h.props.selectedEnvironmentIds == null
          ? m(msg("All environments"))
          : statuses.length === 1
            ? (statuses[0]?.label ?? primaryLabel)
            : m(
                msg`${plural({ count: statuses.length }, { one: part`${{ count: statuses.length }} environments`, other: part`${{ count: statuses.length }} environments` })}`,
              );

      const windowLabel =
        window === null
          ? null
          : window.resolution === "hour" && window.sinceTime && window.untilTime
            ? m(
                msg`${{ start: formatDateTimeShort(window.sinceTime, window.timeZone, hour12, locale) }} to ${{ end: formatDateTimeShort(window.untilTime, window.timeZone, hour12, locale) }}`,
              )
            : m(
                msg`${{ start: formatDayShort(window.sinceDay, locale) }} to ${{ end: formatDayShort(window.untilDay, locale) }}`,
              );

      const refreshButton = () =>
        Button(h, {
          variant: "ghost",
          size: "icon-sm",
          onPress: UsageMessage.PressedRefresh(),
          disabled: busy,
        })
          .attr("aria-label", showingLimits ? m(msg("Refresh limits")) : m(msg("Refresh usage")))
          .attr("aria-busy", busy ? "true" : "false")
          .children(
            LucideIcon(h, RefreshCw, { size: 14 }).attr(
              "class",
              busy ? "size-3.5 motion-safe:animate-spin" : "size-3.5",
            ),
          );

      const headerSelect = (
        kind: "period" | "metric",
        options: ReadonlyArray<{ readonly value: string; readonly label: string }>,
        value: string,
        label: string,
        onPick: (value: string) => UsageMessage | undefined,
      ) =>
        Select.Root(h, {
          key: `${kind}-select`,
          props: {
            open: model.headerSelect === kind,
            items: options,
            value,
            align: "end",
            alignItemWithTrigger: false,
          },
          onEmit: Select.events(h, {
            onOpen: () => UsageMessage.RequestedOpenHeaderSelect({ select: kind }),
            onClose: () => UsageMessage.RequestedCloseHeaderSelect(),
            onPick,
          }),
          view: (select) =>
            h.div.class("contents").children(
              Select.Trigger(h, select, { size: "compact", width: "w-auto" })
                .attr("aria-label", label)
                .class(
                  "min-w-0 border-transparent bg-transparent text-secondary-label shadow-none before:shadow-none dark:bg-transparent hover:bg-accent hover:text-foreground data-popup-open:bg-accent",
                ),
              Select.Content(h, select, {
                children: options.map((option) => Select.Item(h, select, option).key(option.value)),
              }),
            ),
        });

      const periodOptions = WINDOW_OPTIONS.map((option) => ({
        value: String(option.days),
        label: m(option.label),
      }));
      const metricOptions = METRIC_OPTIONS.map((option) => ({
        value: option.value,
        label: m(option.label),
      }));
      const pickPeriod = (value: string) => {
        const days = decodeDays(Number(value));
        return days._tag === "Some" ? UsageMessage.PickedPeriod({ days: days.value }) : undefined;
      };
      const pickMetric = (value: string) => {
        const metric = decodeMetric(value);
        return metric._tag === "Some"
          ? UsageMessage.PickedMetric({ metric: metric.value })
          : undefined;
      };

      const header = h.header
        .class(
          "@container/usage-header flex min-h-12 shrink-0 items-center gap-1 border-b border-border ps-5 pe-2",
        )
        .children(
          h.div
            .class(
              "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-2 @4xl/usage-header:flex",
            )
            .children(
              Breadcrumb(h, {
                label: m(msg("Usage breadcrumb")),
                className: "min-w-0",
                children: [
                  BreadcrumbItem(h).children(h.h1.children(m(msg("Usage")))),
                  BreadcrumbSeparator(h),
                  BreadcrumbItem(h)
                    .class("min-w-10 shrink")
                    .children(
                      EnvironmentFilter(h, {
                        m,
                        open: model.environmentMenuOpen,
                        label: selectedLabel,
                        allSelected: h.props.selectedEnvironmentIds == null,
                        rows: environmentRows,
                        showUsageStatus: !showingLimits,
                        hasIssue: failed.length > 0 || (merged?.contractMismatches.length ?? 0) > 0,
                        isPartial,
                        coverage,
                      }),
                    ),
                  BreadcrumbSeparator(h),
                  BreadcrumbItem(h, { current: true })
                    .class("min-w-10")
                    .children(ProviderFilter(h, { m, open: model.providerMenuOpen, hidden })),
                ],
              }),
              showingLimits || windowLabel === null
                ? null
                : h.span
                    .class(
                      "hidden min-w-0 truncate text-xs text-muted-foreground @7xl/usage-header:block",
                    )
                    .children(windowLabel),
              h.div
                .class(
                  "ms-auto hidden shrink-0 items-center justify-end gap-2 @4xl/usage-header:flex",
                )
                .children(
                  // Limits are always current, so they have no period.
                  showingLimits
                    ? null
                    : h.div.class(SEGMENTED_CLASS).children(
                        SegmentedControl(h, {
                          key: "period",
                          label: m(msg("Usage period")),
                          value: String(model.days),
                          options: periodOptions,
                          onChange: (value) => pickPeriod(value),
                        }),
                      ),
                  h.div.class(SEGMENTED_CLASS).children(
                    SegmentedControl(h, {
                      key: "metric",
                      label: m(msg("Usage metric")),
                      value: model.metric,
                      options: metricOptions,
                      onChange: (value) => pickMetric(value),
                    }),
                  ),
                  refreshButton(),
                ),
              h.div
                .class(
                  "ms-auto flex shrink-0 items-center justify-end gap-1 @4xl/usage-header:hidden",
                )
                .children(
                  showingLimits
                    ? null
                    : headerSelect(
                        "period",
                        periodOptions,
                        String(model.days),
                        m(msg("Usage period")),
                        pickPeriod,
                      ),
                  headerSelect(
                    "metric",
                    metricOptions,
                    model.metric,
                    m(msg("Usage metric")),
                    pickMetric,
                  ),
                  refreshButton(),
                ),
            ),
          Button(h, { variant: "ghost", size: "icon-sm", onPress: UsageMessage.PressedClose() })
            .attr("aria-label", m(msg("Close")))
            .children(LucideIcon(h, X, { size: 16 })),
        );

      const limitSources = limitAnswers.flatMap((answer) =>
        answer?.source == null ? [] : [answer.source],
      );
      const limitsError = limitAnswers.find((answer) => answer?.error != null)?.error ?? null;
      const hiddenDrivers = new Set(
        [...hidden].map((provider) => PROVIDER_PRESENTATION[provider].driver),
      );

      const body =
        accessPrompts.length > 0
          ? UsageAccessQuestion(h, {
              m,
              prompts: accessPrompts,
              contexts: model.access,
              declined: model.accessDeclined,
              saving: h.isRunning(SaveUsageAccess),
              onToggle: (key, checked) => UsageMessage.ToggledAccess({ key, checked }),
              onAnswer: (allow) => UsageMessage.PressedAnswerAccess({ allow }),
            })
          : keys.length === 0
            ? h.p
                .class("text-sm text-muted-foreground")
                .children(
                  environments.length === 0
                    ? showingLimits
                      ? m(msg("Connect an environment to see limits."))
                      : m(msg("Connect an environment to see usage."))
                    : showingLimits
                      ? m(msg("Select an environment to see limits."))
                      : m(msg("Select an environment to see usage.")),
                )
            : showingLimits
              ? limitAnswers.every((answer) => answer === undefined)
                ? null
                : UsageLimits(
                    h,
                    {
                      m,
                      now: model.limitsNow,
                      timestampFormat: model.timestampFormat,
                      openSegment: model.openSegment,
                      primaryEnvironmentId: model.environment?.environmentId ?? null,
                      redeeming: h.isRunning(RedeemResetCredit),
                      creditStatus: model.creditStatus,
                    },
                    limitPresentations(limitSources, hiddenDrivers),
                    limitsError,
                  )
              : merged === null || window === null
                ? failed.length === statuses.length && failed.length > 0
                  ? h.div
                      .class("space-y-2 py-12 text-center text-sm text-muted-foreground")
                      .children(
                        failed.map((status) =>
                          h.p
                            .key(status.environmentId)
                            .children(
                              failed.length > 1
                                ? m(
                                    msg`${{ environment: status.label }}: ${{ error: status.error }}`,
                                  )
                                : (status.error ?? ""),
                            ),
                        ),
                      )
                  : UsageSkeleton(h, m)
                : UsageOverview(h, {
                    m,
                    locale,
                    hour12,
                    data: merged,
                    input: window,
                    metric: chartMetric,
                    breakdown: model.breakdown,
                    hidden,
                    loading: usageLoadingState(statuses),
                    sourceMessages: usageSourceMessages(
                      statuses
                        .flatMap((status) => status.summary?.sources ?? [])
                        .filter((source) => !hidden.has(source.fingerprint.provider)),
                      m,
                    ),
                    showChatGptSharing:
                      model.environment?.chatGptSharing === true && !hidden.has("codex"),
                  });

      const selectedModel =
        merged === null || model.selectedModel === null || showingLimits || window === null
          ? null
          : (merged.models.find(
              (entry) => `${entry.provider}:${entry.model}` === model.selectedModel,
            ) ?? null);

      // apps/web's AppRouteModal: a press on the backdrop closes the page, as Esc does.
      return h.div
        .attr("data-app-modal", "")
        .class("fixed inset-0 z-50 flex items-center justify-center sm:p-6 lg:p-10")
        .children(
          h.div
            .attr("aria-hidden", "true")
            .attr("data-slot", "dialog-backdrop")
            .class("absolute inset-0 bg-background/60 backdrop-blur-[4px] dark:bg-background/64")
            .on("click", UsageMessage.PressedClose()),
          h.section
            .attr("role", "dialog")
            .attr("aria-label", m(msg("Usage")))
            .attr("data-slot", "dialog-popup")
            .class(
              "relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground outline-none sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:border-border sm:shadow-2xl/40",
            )
            .children(
              header,
              ScrollArea.Root(h, {
                view: (scrollArea) =>
                  ScrollArea.Area(h, scrollArea)
                    .class("min-h-0 flex-1")
                    .children(
                      ScrollArea.Viewport(h, scrollArea).children(
                        // apps/web's observed content overrides Base UI's fit-content minimum, so a
                        // long model name wraps the table instead of widening the page on phones.
                        ScrollArea.Content(h, scrollArea)
                          .attr("style", "min-width:0")
                          .children(
                            h.div
                              .class(
                                "mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 pt-6 pb-12 sm:px-6",
                              )
                              .children(body),
                          ),
                      ),
                      ScrollArea.Scrollbar(h, scrollArea),
                    ),
              }),
              selectedModel === null || window === null
                ? null
                : UsageModelDialog(h, {
                    m,
                    locale,
                    hour12,
                    model: selectedModel,
                    statuses,
                    metric: chartMetric,
                    input: window,
                  }),
              model.priceDialog === null
                ? null
                : UsagePriceDialog(h, {
                    m,
                    dialog: model.priceDialog,
                    selected: pricedTargets(model.priceDialog),
                    changed: priceDialogChanged(model.priceDialog),
                    saving: h.isRunning(SaveUsagePrices),
                    usageModels: pricedTargets(model.priceDialog).flatMap(
                      (target) =>
                        model.answers[target.environmentId]?.summary?.buckets.map(
                          (bucket) => bucket.model,
                        ) ?? [],
                    ),
                  }),
              model.confirmingCredit === null
                ? null
                : ResetCreditDialog(h, m, model.confirmingCredit.choice),
            ),
        );
    },
  })
  .pipe(
    Component.provide(FetchUsageEnvironment.layer),
    Component.provide(SaveUsagePrices.layer),
    Component.provide(LoadPriceTarget.layer),
    Component.provide(RedeemResetCredit.layer),
    Component.provide(SaveUsageAccess.layer),
  );

/** Summaries, limits and prices come from every selected environment; credits are the primary's. */
export const UsageView = UsageViewBase;
