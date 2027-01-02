import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import * as Subscription from "effect/ui/Subscription";
import { unansweredUsageAccessRequests } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { mergeAnsweredUsage } from "@t3tools/client-runtime/state/usage-selection";
import {
  usageEnvironmentProgress,
  usageLoadingState,
  updatingProvidersLabel,
} from "@t3tools/client-runtime/state/usage-progress";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import {
  USAGE_CONTRACT_VERSION,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatDateTimeShort, formatDayShort } from "@t3tools/shared/usageFormat";
import { formatUsageContractMismatch, usageSourceMessages } from "@t3tools/shared/usageFormatCopy";
import { isCompatibleUsageContractVersion, mergeUsage } from "@t3tools/shared/usageMerge";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { appModalTitlebarInsets } from "../lib/nativeTitlebar.ts";
import { msg, plural, part } from "gt-i18n";
import { RefreshCw, X } from "lucide";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  environmentPinFailedToast,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./settings/connections/environmentPin.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS, resolveShortcutCommand } from "../lib/keybindings.ts";
import { resolveHour12 } from "../lib/time.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { GetUsageEnvironment } from "../queries/usage/GetUsageEnvironment.ts";
import { GetUsageDiagnosticsAccess } from "../queries/usage/GetUsageDiagnosticsAccess.ts";
import { LiveUsageAccess } from "../queries/usage/LiveUsageAccess.ts";
import { LiveUsageLimits, type UsageLimitsAnswer } from "../queries/usage/LiveUsageLimits.ts";
import { LiveUsageSummary, type UsageSummaryAnswer } from "../queries/usage/LiveUsageSummary.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as WorkflowsApi from "../services/WorkflowsApi.ts";
import { Button, Dialog, LucideIcon, ScrollArea, Select, Toast } from "../ui/index.ts";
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
import { type UsageError, type UsageRequestError, usageErrorText } from "../services/UsageApi.ts";
import { limitPresentations, ResetCreditDialog, UsageLimits } from "./usage/UsageLimits.ts";
import {
  DEFAULT_USAGE_PREFERENCES,
  selectedKeys,
  connectedSelectedKeys,
  SaveUsagePreferences,
  showOtherModelsPreference,
  usagePreferences,
  UsageEvents,
  UsageMessage,
  UsageMetric,
  UsageModel,
  UsageProps,
  UsageWindowDays,
  PriceTarget,
  type LimitSource,
  type PriceDialog,
  type UsageAccessContext,
  type UsageEnvironment,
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
  isModelOnlyPriceRow,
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
  // The page's own environment shows its saved prices in the dialog it opens next.
  invalidates: ({ environmentId }) => [GetUsageEnvironment.entry({ environmentId })],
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
    environmentId: EnvironmentId,
    input: ProviderConsumeResetCreditInput,
    locale: Schema.optional(Schema.String),
  },
  success: UsageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const services = yield* EnvironmentServices.EnvironmentServices;
      // The primary's own API; another environment's comes from its services.
      const primary = yield* WorkflowsApi.WorkflowsApi;
      return ({ account, environmentId, input, locale }) => {
        const m = messagesFor(locale);
        // apps/web uses the credit on the environment whose agent holds the account.
        return EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(WorkflowsApi.WorkflowsApi, (api) => api.usage.consumeResetCredit(input)),
        ).pipe(
          Effect.provideService(EnvironmentServices.EnvironmentServices, services),
          Effect.provideService(WorkflowsApi.WorkflowsApi, primary),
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
      };
    }),
  );
}

/** Reads each environment's summary again past its kept answer, once Refresh already skips it. */
class RefreshUsageSummaries extends Command.Service<RefreshUsageSummaries>()(
  "usage/RefreshUsageSummaries",
  {
    args: { environmentIds: Schema.Array(EnvironmentId), days: UsageWindowDays },
    success: Component.Noop,
    invalidates: ({ environmentIds, days }) =>
      environmentIds.map((environmentId) =>
        LiveUsageSummary.entry({ environmentId, days, fresh: true }),
      ),
  },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

/**
 * Asks each environment's providers for their limits again, once the tab already does: past the
 * 5-minute wait an automatic refresh keeps, as apps/web's Refresh.
 */
class RefreshUsageLimits extends Command.Service<RefreshUsageLimits>()("usage/RefreshUsageLimits", {
  args: { environmentIds: Schema.Array(EnvironmentId) },
  success: Component.Noop,
  invalidates: ({ environmentIds }) =>
    environmentIds.map((environmentId) => LiveUsageLimits.entry({ environmentId, refresh: true })),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const services = yield* EnvironmentServices.EnvironmentServices;
      const primary = yield* WorkflowsApi.WorkflowsApi;
      return ({ environmentIds }) =>
        Effect.forEach(
          environmentIds,
          (environmentId) =>
            EnvironmentServices.inEnvironment(environmentId)(
              Effect.flatMap(WorkflowsApi.WorkflowsApi, (api) => api.usage.allowLimitsRefresh),
            ).pipe(Effect.ignore),
          { discard: true },
        ).pipe(
          Effect.provideService(EnvironmentServices.EnvironmentServices, services),
          Effect.provideService(WorkflowsApi.WorkflowsApi, primary),
          Effect.as(Component.noop),
        );
    }),
  );
}

interface Answer {
  readonly summary: UsageSummary | null;
  readonly loading: boolean;
  readonly error: string | null;
}

interface LimitsAnswer {
  readonly source: LimitSource | null;
  readonly loading: boolean;
  readonly error: string | null;
}

interface Each<Args, A, E> {
  readonly args: Args;
  readonly result: AsyncResult.AsyncResult<A, E>;
}

/** What the queries hold, in the shape the page reads. */
interface UsageData {
  readonly environment: UsageEnvironment | null;
  readonly timestampFormat: TimestampFormat;
  readonly showUsed: boolean;
  readonly window: UsageSummaryInput | null;
  readonly answers: Readonly<Record<EnvironmentId, Answer>>;
  readonly limits: Readonly<Record<EnvironmentId, LimitsAnswer>>;
  readonly limitsNow: number;
  readonly access: Readonly<Record<EnvironmentId, UsageAccessContext>>;
}

const errorText = <E extends UsageError>(result: AsyncResult.AsyncResult<unknown, E>) =>
  Option.getOrNull(Option.map(AsyncResult.error(result), usageErrorText));

/**
 * Whether the results still hold the model whose details are open. Results not in yet keep them,
 * as apps/web keeps the last shown answer while the next loads.
 */
const showsSelectedModel = (
  props: UsageProps,
  model: UsageModel,
  queries: Parameters<typeof usageData>[0],
) => {
  if (model.metric === "limits") return false;
  const answers = usageData(queries, model.days).answers;
  const hidden = new Set<UsageProviderKind>(model.hiddenProviders);
  const answered = selectedKeys(props).flatMap((environmentId) => {
    const summary = answers[environmentId]?.summary ?? null;
    return summary === null
      ? []
      : [
          {
            environmentId,
            label: environmentId,
            summary: {
              ...summary,
              buckets: summary.buckets.filter((bucket) => !hidden.has(bucket.provider)),
            },
          },
        ];
  });
  return (
    answered.length === 0 ||
    mergeUsage(answered, USAGE_CONTRACT_VERSION).models.some(
      (entry) => `${entry.provider}:${entry.model}` === model.selectedModel,
    )
  );
};

const usageData = (
  queries: {
    readonly environment: AsyncResult.AsyncResult<UsageEnvironment, UsageError>;
    readonly clientSettings: AsyncResult.AsyncResult<
      { readonly timestampFormat: TimestampFormat; readonly usageLimitsShowUsed: boolean },
      never
    >;
    readonly summaries: ReadonlyArray<
      Each<
        { readonly environmentId: EnvironmentId; readonly days: number },
        UsageSummaryAnswer,
        UsageError
      >
    >;
    readonly limits: ReadonlyArray<
      Each<{ readonly environmentId: EnvironmentId }, UsageLimitsAnswer, UsageRequestError>
    >;
    readonly access: ReadonlyArray<
      Each<{ readonly environmentId: EnvironmentId }, UsageAccessContext, never>
    >;
  },
  days: number,
): UsageData => {
  const shown = queries.summaries.flatMap(({ result }) =>
    Option.toArray(AsyncResult.value(result)),
  );
  const answers: Record<EnvironmentId, Answer> = {};
  for (const { args, result } of queries.summaries) {
    const value = Option.getOrNull(AsyncResult.value(result));
    const failed = AsyncResult.isFailure(result);
    answers[args.environmentId] = {
      // A failed refresh keeps its figures; a failed new period drops the previous one's.
      summary: value === null || (failed && value.days !== args.days) ? null : value.summary,
      loading: failed
        ? false
        : value === null ||
          result.waiting ||
          (!value.settled && value.summary.sources.some((source) => source.refreshing === true)),
      error: errorText(result),
    };
  }
  const limits: Record<EnvironmentId, LimitsAnswer> = {};
  let limitsNow = 0;
  for (const { args, result } of queries.limits) {
    const value = Option.getOrNull(AsyncResult.value(result));
    if (value === null && !AsyncResult.isFailure(result)) continue;
    limitsNow = Math.max(limitsNow, value?.now ?? 0);
    limits[args.environmentId] = {
      source: value?.source ?? null,
      loading: false,
      error: errorText(result),
    };
  }
  const access: Record<EnvironmentId, UsageAccessContext> = {};
  for (const { args, result } of queries.access) {
    const value = Option.getOrNull(AsyncResult.value(result));
    if (value !== null) access[args.environmentId] = value;
  }
  return {
    environment: Option.getOrNull(AsyncResult.value(queries.environment)),
    timestampFormat: Option.match(AsyncResult.value(queries.clientSettings), {
      onNone: () => "locale" as const,
      onSome: (settings) => settings.timestampFormat,
    }),
    showUsed: Option.match(AsyncResult.value(queries.clientSettings), {
      onNone: () => false,
      onSome: (settings) => settings.usageLimitsShowUsed,
    }),
    window: (shown.find((answer) => answer.days === days) ?? shown[0])?.window ?? null,
    answers,
    limits,
    limitsNow,
    access,
  };
};

/** The agents still waiting for a usage access answer that this session may save. */
const accessPromptsOf = (
  model: UsageModel,
  data: UsageData,
  keys: ReadonlyArray<EnvironmentId>,
  labelOf: (key: EnvironmentId) => string,
): ReadonlyArray<UsageAccessPrompt> =>
  keys.flatMap((key) => {
    const context = data.access[key];
    return unansweredUsageAccessRequests({
      canAnswer: context?.canAnswer === true,
      summary: data.answers[key]?.summary ?? null,
      config: context ?? null,
    }).map((request) => ({
      environmentId: key,
      environmentLabel: labelOf(key),
      instanceId: request.instanceId,
      driver: request.driver,
    }));
  });

const environmentLabelOf =
  (props: UsageProps, environment: UsageEnvironment | null, fallback: string) =>
  (key: EnvironmentId) =>
    (props.environments ?? []).find((env) => env.environmentId === key)?.label ??
    environment?.label ??
    fallback;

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

/** apps/web keeps "Apply to" open while the only change is a row naming a model. */
const priceDestinationLocked = (dialog: PriceDialog) =>
  usagePriceRowsChanged(
    dialog.rows.filter((row) => !isModelOnlyPriceRow(row)),
    savedDialogRows(dialog),
  );

/** The selected environments' rows, keeping model-only rows for models none of them price. */
const withSelectionRows = (dialog: PriceDialog): PriceDialog => {
  const rows = savedDialogRows(dialog);
  const drafts = dialog.rows.filter(
    (row) => isModelOnlyPriceRow(row) && !rows.some((saved) => saved.model === row.model.trim()),
  );
  return { ...dialog, error: null, rows: [...rows, ...drafts] };
};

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
  environment: UsageEnvironment | null,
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
            label: environment?.label ?? resolve(msg("This environment")),
          },
        ];
  // Known prices still wait on the session's permissions, as apps/web's do.
  const targets: ReadonlyArray<PriceTarget> = choices.map((choice) =>
    environment?.environmentId === choice.environmentId
      ? {
          ...choice,
          prices: environment.prices,
          aliases: environment.aliases,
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

/** The environments whose usage this session may read, once their grants have answered. */
const readableKeys = (
  keys: ReadonlyArray<EnvironmentId>,
  grants: ReadonlyArray<{
    readonly args: { readonly environmentId: EnvironmentId };
    readonly result: AsyncResult.AsyncResult<boolean, unknown>;
  }>,
) => {
  const readable = new Set(
    grants.flatMap(({ args, result }) =>
      Option.getOrElse(AsyncResult.value(result), () => false) ? [args.environmentId] : [],
    ),
  );
  return keys.filter((key) => readable.has(key));
};

const UsageViewBase = Html.component({
  name: "UsageView",
  props: UsageProps,
  model: UsageModel,
  message: UsageMessage,
  events: UsageEvents,
  reads: { i18n: I18n },
  queries: {
    environment: {
      query: GetUsageEnvironment,
      args: ({ props }) => ({ environmentId: props.primaryEnvironmentId }),
    },
    clientSettings: { query: LiveClientSettings, args: () => ({}) },
    // apps/web reads the summary on every tab, so Cost and Tokens are ready when picked.
    // client-runtime's resolveUsageAccess: only sessions with diagnostics access read usage.
    diagnostics: {
      queryMany: GetUsageDiagnosticsAccess,
      args: ({ props }) => connectedSelectedKeys(props).map((environmentId) => ({ environmentId })),
    },
    summaries: {
      queryMany: LiveUsageSummary,
      args: ({ props, model, queries }) =>
        readableKeys(connectedSelectedKeys(props), queries.diagnostics).map((environmentId) => ({
          environmentId,
          days: model.days,
          fresh: model.refreshed,
        })),
    },
    limits: {
      queryMany: LiveUsageLimits,
      args: ({ props, model }) =>
        model.metric === "limits"
          ? connectedSelectedKeys(props).map((environmentId) => ({
              environmentId,
              refresh: model.limitsRefreshed,
            }))
          : [],
    },
    access: {
      queryMany: LiveUsageAccess,
      args: ({ props }) => connectedSelectedKeys(props).map((environmentId) => ({ environmentId })),
    },
  },
  restore: (model) => ({
    ...model,
    providerMenuOpen: false,
    environmentMenuOpen: false,
    environmentOrder: [],
    environmentHighlight: null,
    headerSelect: null,
    openSegment: null,
    confirmingCredit: null,
    limitsMenu: null,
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
        environmentOrder: [],
        environmentHighlight: null,
        headerSelect: null,
        breakdown: "model",
        selectedModel: null,
        refreshed: false,
        // apps/web reads every provider's limits again when the tab first opens.
        limitsRefreshed: preferences.metric === "limits",
        openSegment: null,
        priceDialog: null,
        confirmingCredit: null,
        creditStatus: null,
        redeemingCredit: null,
        revealedEmails: [],
        showOtherModels: showOtherModelsPreference.readOr(false),
        limitsMenu: null,
        accessDeclined: [],
      });
    },
    update: {
      PickedPeriod: ($, { days }) =>
        days === $.model.days
          ? $.model
          : $.evolve({ days, headerSelect: null }).run(
              SaveUsagePreferences.make({ patch: { windowDays: days } }),
            ),
      PickedMetric: ($, { metric }) =>
        metric === $.model.metric
          ? $.evolve({ headerSelect: null })
          : $.evolve({
              metric,
              headerSelect: null,
              limitsRefreshed: $.model.limitsRefreshed || metric === "limits",
            }).run(SaveUsagePreferences.make({ patch: { metric } })),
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
          SaveUsagePreferences.make({ patch: { hiddenProviders: next } }),
        );
      },
      RequestedOpenEnvironmentMenu: ($) =>
        $.evolve({
          environmentMenuOpen: true,
          environmentOrder: ($.props.environments ?? []).map((env) => env.environmentId),
          environmentHighlight: null,
        }),
      HighlightedEnvironmentRow: ($, { value }) => $.evolve({ environmentHighlight: value }),
      PressedPinEnvironment: ($, { environmentId, pinned }) =>
        $.run(
          setEnvironmentPinned(environmentId, pinned, (error) =>
            UsageMessage.CompletedPinEnvironment({ pinned, error }),
          ),
        ),
      CompletedPinEnvironment: ($, { pinned, error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
            ),
      RequestedCloseEnvironmentMenu: ($) => $.evolve({ environmentMenuOpen: false }),
      PickedEnvironmentMenuItem: ($, { value }) => {
        if (value === MODEL_PRICES) {
          const { dialog, loads } = openPriceDialog(
            $.props,
            Option.getOrNull(AsyncResult.value($.queries.environment)),
            $.reads.i18n.locale,
          );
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
          ? $.evolve({ limitsRefreshed: true }).run(
              RefreshUsageLimits.make({ environmentIds: connectedSelectedKeys($.props) }),
            )
          : $.model.refreshed
            ? $.run(
                RefreshUsageSummaries.make({
                  environmentIds: connectedSelectedKeys($.props),
                  days: $.model.days,
                }),
              )
            : $.evolve({ refreshed: true }),
      PressedClose: ($) => $.emit(UsageEvents.RequestedClose()),
      PressedShortcut: ($, { command }) => {
        if (command === "usage.open") return $.emit(UsageEvents.RequestedClose());
        const metric = METRIC_OPTIONS.find((option) => option.command === command)?.value;
        if (metric !== undefined) {
          return metric === $.model.metric
            ? $.model
            : $.evolve({
                metric,
                limitsRefreshed: $.model.limitsRefreshed || metric === "limits",
              }).run(SaveUsagePreferences.make({ patch: { metric } }));
        }
        const days = periodOfCommand(command);
        return days === undefined || $.model.metric === "limits" || days === $.model.days
          ? $.model
          : $.evolve({ days }).run(SaveUsagePreferences.make({ patch: { windowDays: days } }));
      },
      RequestedOpenSegment: ($, { key }) => $.evolve({ openSegment: key }),
      RequestedCloseSegment: ($) => $.evolve({ openSegment: null }),
      PressedSetModelPrice: ($, { model }) => {
        const { dialog, loads } = openPriceDialog(
          $.props,
          Option.getOrNull(AsyncResult.value($.queries.environment)),
          $.reads.i18n.locale,
          model,
        );
        return $.evolve({ selectedModel: null, priceDialog: dialog }).run(...loads);
      },
      RequestedClosePriceDialog: ($) => $.evolve({ priceDialog: null }),
      FocusedPriceRow: ($, { id }) =>
        $.model.priceDialog === null
          ? $
          : $.evolve({ priceDialog: { ...$.model.priceDialog, editingRowId: id } }),
      LeftPriceRow: ($, { id }) =>
        $.model.priceDialog?.editingRowId !== id
          ? $
          : $.evolve({ priceDialog: { ...$.model.priceDialog, editingRowId: null } }),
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
        if (dialog === null || priceDestinationLocked(dialog)) return $.model;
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
        return $.evolve({
          priceDialog: withSelectionRows({ ...dialog, selectedIds, results: [] }),
        });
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
            if (dialog.results.length > 0 && settled) return withSavedRows(next);
            return priceDestinationLocked(dialog) ? next : withSelectionRows(next);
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
        const resolve = messagesFor($.reads.i18n.locale);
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
          refreshed: true,
        }).run(
          ...(target === undefined
            ? []
            : [
                LoadPriceTarget.make({
                  environmentId,
                  label: target.label,
                  locale: $.reads.i18n.locale,
                }),
              ]),
          ...($.model.refreshed
            ? [
                RefreshUsageSummaries.make({
                  environmentIds: connectedSelectedKeys($.props),
                  days: $.model.days,
                }),
              ]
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
      PressedUseCredit: ($, { account, environmentId, choice }) =>
        $.evolve({ openSegment: null, confirmingCredit: { account, environmentId, choice } }),
      RequestedCloseCreditDialog: ($) => $.evolve({ confirmingCredit: null }),
      RequestedOpenLimitsMenu: ($, { driver }) => $.evolve({ limitsMenu: driver }),
      RequestedCloseLimitsMenu: ($) => $.evolve({ limitsMenu: null }),
      ToggledOtherModels: ($) => {
        const showOtherModels = !$.model.showOtherModels;
        return $.evolve({ showOtherModels }).run(showOtherModelsPreference.save(showOtherModels));
      },
      ToggledRevealEmail: ($, { account }) =>
        $.evolve({
          revealedEmails: (shown) =>
            shown.includes(account) ? shown.filter((key) => key !== account) : [...shown, account],
        }),
      PressedConfirmCredit: ($) => {
        const confirming = $.model.confirmingCredit;
        return confirming === null
          ? $.model
          : $.evolve({
              confirmingCredit: null,
              redeemingCredit: { account: confirming.account, key: confirming.choice.key },
              creditStatus: {
                account: confirming.account,
                text: messagesFor($.reads.i18n.locale)(msg("Using reset credit…")),
              },
            }).run(
              RedeemResetCredit.make({
                account: confirming.account,
                environmentId: confirming.environmentId,
                input: confirming.choice.input,
                locale: $.reads.i18n.locale,
              }),
            );
      },
      CompletedRedeemCredit: ($, { account, status }) =>
        $.evolve({ creditStatus: { account, text: status }, limitsRefreshed: true }).run(
          ...($.model.limitsRefreshed
            ? [RefreshUsageLimits.make({ environmentIds: connectedSelectedKeys($.props) })]
            : []),
        ),
      ToggledAccess: ($, { key, checked }) =>
        $.evolve({
          accessDeclined: (declined) =>
            checked
              ? declined.filter((entry) => entry !== key)
              : [...declined.filter((entry) => entry !== key), key],
        }),
      PressedAnswerAccess: ($, { allow }) => {
        const m = messagesFor($.reads.i18n.locale);
        const data = usageData($.queries, $.model.days);
        const prompts = accessPromptsOf(
          $.model,
          data,
          selectedKeys($.props),
          environmentLabelOf($.props, data.environment, m(msg("This environment"))),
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
      SucceededSaveAccess: ($) =>
        $.evolve({ accessDeclined: [], refreshed: true }).run(
          ...($.model.refreshed
            ? [
                RefreshUsageSummaries.make({
                  environmentIds: connectedSelectedKeys($.props),
                  days: $.model.days,
                }),
              ]
            : []),
        ),
      FailedSaveAccess: ($, { message }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: "usage-access",
            variant: "error",
            title: messagesFor($.reads.i18n.locale)(msg("Could not save usage access")),
            description: message ?? undefined,
          }),
        ),
    },
    subscriptions: ({ model, props, queries }) => {
      const keybindings = Option.match(AsyncResult.value(queries.environment), {
        onNone: () => DEFAULT_RESOLVED_KEYBINDINGS,
        onSome: (environment) => environment.keybindings,
      });
      return [
        // apps/web's UsageModelDialogHost: a model that leaves the results drops its details, so
        // its return doesn't reopen them.
        model.selectedModel !== null &&
          !showsSelectedModel(props, model, queries) &&
          Subscription.make(
            `usage-model-left:${model.selectedModel}`,
            Stream.make(UsageMessage.RequestedCloseModelDialog()),
          ),
        HtmlSubscription.onDocument("keydown", (press) => {
          if (press.defaultPrevented || press.repeat || press.composing || press.editable) {
            return undefined;
          }
          // A dialog, menu or popover over the page takes its own shortcuts; Escape is the Dialog's.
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
          const command = resolveShortcutCommand(press, {
            keybindings,
            context: { usagePageOpen: true },
          });
          return command !== null && SHORTCUT_COMMANDS.has(command)
            ? UsageMessage.PressedShortcut({ command })
            : undefined;
        }),
      ];
    },
    view: (h, model) => {
      const locale = h.reads.i18n.locale;
      const m = messagesFor(locale);
      const pageKeybindings = Option.match(AsyncResult.value(h.queries.environment), {
        onNone: () => DEFAULT_RESOLVED_KEYBINDINGS,
        onSome: (environment) => environment.keybindings,
      });
      const data = usageData(h.queries, model.days);
      const hour12 = resolveHour12(data.timestampFormat);
      const hidden = new Set<UsageProviderKind>(model.hiddenProviders);
      const showingLimits = model.metric === "limits";
      const chartMetric = model.metric === "tokens" ? "tokens" : "cost";
      const environments = model.environmentMenuOpen
        ? keepEnvironmentOrder(h.props.environments ?? [], model.environmentOrder)
        : (h.props.environments ?? []);
      const keys = selectedKeys(h.props);
      const primaryLabel = data.environment?.label ?? m(msg("This environment"));
      const labelOf = environmentLabelOf(h.props, data.environment, primaryLabel);
      const accessPrompts = accessPromptsOf(model, data, keys, labelOf);
      const access = new Map(
        h.queries.diagnostics.map(({ args, result }) => [args.environmentId, result] as const),
      );
      const offline = new Set(
        (h.props.environments ?? []).flatMap((env) =>
          env.offline === true ? [env.environmentId] : [],
        ),
      );
      const statusOf = (key: EnvironmentId): EnvironmentUsageStatus => {
        // client-runtime's resolveUsageAccess: an offline environment can't check its session.
        if (offline.has(key)) {
          return {
            environmentId: key,
            label: labelOf(key),
            pinned: false,
            isPending: false,
            canReadDiagnostics: false,
            accessRequests: [],
            isConnected: false,
            error: m(msg("This environment is not connected.")),
            summary: null,
          };
        }
        const answer = data.answers[key] ?? { summary: null, loading: true, error: null };
        const grant = access.get(key);
        const canRead =
          grant !== undefined && Option.getOrElse(AsyncResult.value(grant), () => false);
        if (!canRead) {
          const checking = grant === undefined || AsyncResult.isInitial(grant);
          return {
            environmentId: key,
            label: labelOf(key),
            pinned: false,
            isPending: checking,
            canReadDiagnostics: false,
            accessRequests: [],
            isConnected: true,
            error: checking
              ? null
              : grant !== undefined && AsyncResult.isFailure(grant)
                ? m(msg("Could not check this connection's access to diagnostics and usage."))
                : m(msg("This connection does not have access to diagnostics and usage.")),
            summary: null,
          };
        }
        return {
          environmentId: key,
          label: labelOf(key),
          pinned: false,
          isPending: answer.loading,
          canReadDiagnostics: true,
          accessRequests: unansweredUsageAccessRequests({
            canAnswer: data.access[key]?.canAnswer === true,
            summary: answer.summary,
            config: data.access[key] ?? null,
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
      const limitAnswers = connectedSelectedKeys(h.props).map((key) => data.limits[key]);
      const busy = showingLimits
        ? limitAnswers.some((answer) => answer === undefined || answer.loading)
        : statuses.some((status) => status.isPending);
      const window = data.window;

      const environmentRows = environments.map((env) => {
        const key = env.environmentId;
        const status = keys.includes(key) ? statusOf(key) : null;
        const progress = status === null ? null : usageEnvironmentProgress(status);
        return {
          key,
          environmentId: env.environmentId,
          label: env.label,
          pinned: env.pinned === true,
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
          // apps/web: usage refreshes only where this session may read it.
          disabled:
            busy || (!showingLimits && !statuses.some((status) => status.canReadDiagnostics)),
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
              Select.Trigger(h, select, {
                size: "compact",
                width: "w-auto",
                variant: "quiet",
              }).attr("aria-label", label),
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
                        highlighted: model.environmentHighlight,
                        keybindings: pageKeybindings,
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
              contexts: data.access,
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
                      now: data.limitsNow,
                      timestampFormat: data.timestampFormat,
                      showUsed: data.showUsed,
                      openSegment: model.openSegment,
                      primaryEnvironmentId: data.environment?.environmentId ?? null,
                      redeeming: h.isRunning(RedeemResetCredit) ? model.redeemingCredit : null,
                      creditStatus: model.creditStatus,
                      revealedEmails: model.revealedEmails,
                      showOtherModels: model.showOtherModels,
                      limitsMenu: model.limitsMenu,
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
                      data.environment?.chatGptSharing === true && !hidden.has("codex"),
                  });

      const selectedModel =
        merged === null || model.selectedModel === null || showingLimits || window === null
          ? null
          : (merged.models.find(
              (entry) => `${entry.provider}:${entry.model}` === model.selectedModel,
            ) ?? null);

      // apps/web's AppRouteModal: a press on the backdrop closes the page, as Esc does. Dialogs,
      // menus and popovers drawn inside take Escape first.
      return Dialog.Root(h, {
        key: "usage",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => UsageMessage.PressedClose() }),
        view: (dialog) =>
          h.div.class("contents").children(
            dialog.portal(h.div)?.children(
              dialog.backdrop(
                h.div
                  .attr("data-slot", "dialog-backdrop")
                  .class(
                    "fixed inset-0 z-50 bg-background/60 backdrop-blur-[4px] dark:bg-background/64",
                  ),
              ) ?? null,
              dialog
                .viewport(
                  h.div
                    .attr("data-slot", "dialog-viewport")
                    .attr("style", appModalTitlebarInsets())
                    .class(
                      "fixed inset-0 z-50 flex items-center justify-center sm:p-6 sm:pt-(--app-modal-sm-top) lg:p-10 lg:pt-(--app-modal-lg-top)",
                    ),
                )
                .children(
                  dialog
                    .popup(
                      // apps/web opens Usage with no control focused, so none draws a ring.
                      dialog
                        .initialFocus(h.div)
                        .attr("aria-label", m(msg("Usage")))
                        .attr("data-slot", "dialog-popup")
                        .attr("data-app-modal", "")
                        .class(
                          "relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground outline-none sm:max-h-[60rem] sm:max-w-[80rem] sm:rounded-2xl sm:border sm:border-border sm:shadow-2xl/40",
                        ),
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
                            locale: h.reads.i18n.locale,
                            dialog: model.priceDialog,
                            selected: pricedTargets(model.priceDialog),
                            changed: priceDialogChanged(model.priceDialog),
                            destinationLocked: priceDestinationLocked(model.priceDialog),
                            saving: h.isRunning(SaveUsagePrices),
                            usageModels: pricedTargets(model.priceDialog).flatMap(
                              (target) =>
                                data.answers[target.environmentId]?.summary?.buckets.map(
                                  (bucket) => bucket.model,
                                ) ?? [],
                            ),
                          }),
                      model.confirmingCredit === null
                        ? null
                        : ResetCreditDialog(h, m, model.confirmingCredit.choice),
                    ),
                ),
            ) ?? null,
          ),
      });
    },
  })
  .pipe(
    Component.provide(RefreshUsageSummaries.layer),
    Component.provide(RefreshUsageLimits.layer),
    Component.provide(SaveUsagePrices.layer),
    Component.provide(LoadPriceTarget.layer),
    Component.provide(RedeemResetCredit.layer),
    Component.provide(SaveUsageAccess.layer),
    Component.provide(SetEnvironmentPinned.layer),
  );

/** apps/web's keepOrder: `items` in `order`, any it does not name after, in their own order. */
const keepEnvironmentOrder = <T extends { readonly environmentId: EnvironmentId }>(
  items: ReadonlyArray<T>,
  order: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<T> => {
  const rank = new Map(order.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({ item, rank: rank.get(item.environmentId) ?? order.length + index }))
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
};

/**
 * Summaries, limits and prices come from every selected environment; credits are the primary's.
 * The queries name their environment in their args, so one Layer serves them all.
 */
export const UsageView = UsageViewBase.pipe(
  Component.provide(
    Layer.mergeAll(
      GetUsageEnvironment.layer,
      LiveClientSettings.layer,
      LiveUsageSummary.layer,
      LiveUsageLimits.layer,
      LiveUsageAccess.layer,
      GetUsageDiagnosticsAccess.layer,
    ),
  ),
);
