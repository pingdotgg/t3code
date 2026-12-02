import { UiSchema } from "@effect/ui";
import {
  ProviderConsumeResetCreditInput,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderUsageAccess,
  ResolvedKeybindingsConfig,
  ServerProvider,
  UsageModelPriceOverride,
  UsageLimitSourceSnapshots,
  UsageProviderKind,
  UsageSummary,
  UsageSummaryInput,
  EnvironmentId,
} from "@t3tools/contracts";
import { TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";
import { UsagePriceRow } from "./usagePrices.ts";

export const UsageEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** A Codex provider here shares ChatGPT usage, which ChatGPT itself manages. */
  chatGptSharing: Schema.Boolean,
  keybindings: ResolvedKeybindingsConfig,
  prices: Schema.Record(Schema.String, UsageModelPriceOverride),
  aliases: Schema.Record(Schema.String, Schema.String),
});
export type UsageEnvironment = typeof UsageEnvironment.Type;

/** What one environment reports for the Limits tab: its providers, as `server.getConfig` has them. */
export const LimitSource = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  providers: Schema.Array(ServerProvider),
  /** Hub and HTTP quota sources, which only the live config stream carries. */
  usageLimitSources: Schema.optional(UsageLimitSourceSnapshots),
});
export type LimitSource = typeof LimitSource.Type;

/**
 * Whether this session may answer an environment's usage access question, and the live config
 * that says which agents are still unanswered and turned on.
 */
export const UsageAccessContext = Schema.Struct({
  canAnswer: Schema.Boolean,
  settings: Schema.Struct({
    providerInstances: Schema.Record(
      ProviderInstanceId,
      Schema.Struct({ usageAccess: Schema.optionalKey(ProviderUsageAccess) }),
    ),
  }),
  providers: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      enabled: Schema.Boolean,
      displayName: Schema.optional(Schema.String),
      accentColor: Schema.optional(Schema.String),
    }),
  ),
});
export type UsageAccessContext = typeof UsageAccessContext.Type;

/** One agent's usage access answer, saved into its environment's provider instance. */
export const UsageAccessAnswer = Schema.Struct({
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  access: ProviderUsageAccess,
});
export type UsageAccessAnswer = typeof UsageAccessAnswer.Type;

export const ResetCreditChoiceView = Schema.Struct({
  key: Schema.String,
  summary: Schema.String,
  actionLabel: Schema.String,
  confirmDescription: Schema.String,
  availableCount: Schema.Number,
  input: ProviderConsumeResetCreditInput,
});
export type ResetCreditChoiceView = typeof ResetCreditChoiceView.Type;

export const UsageMetric = Schema.Literals(["cost", "tokens", "limits"]);
export type UsageMetric = typeof UsageMetric.Type;
export const UsageWindowDays = Schema.Literals([1, 7, 30, 90]);
const Breakdown = Schema.Literals(["model", "time"]);

/** apps/web's usagePagePreferences: the tab, the period and the hidden providers survive a reload. */
const UsagePreferences = Schema.Struct({
  metric: UsageMetric,
  windowDays: UsageWindowDays,
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
});
export const usagePreferences = storedJson("t3code:usage-page-preferences:v1", UsagePreferences);
export const DEFAULT_USAGE_PREFERENCES: typeof UsagePreferences.Type = {
  metric: "limits",
  windowDays: 30,
};

/** An environment the prices dialog can write to; `unavailable` says why it can't yet. */
export const PriceTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  prices: Schema.NullOr(Schema.Record(Schema.String, UsageModelPriceOverride)),
  aliases: Schema.Record(Schema.String, Schema.String),
  unavailable: Schema.NullOr(Schema.String),
});
export type PriceTarget = typeof PriceTarget.Type;

export const PriceSaveResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  status: Schema.Literals(["saving", "saved", "failed"]),
  error: Schema.NullOr(Schema.String),
});
export type PriceSaveResult = typeof PriceSaveResult.Type;

export const PriceDialog = Schema.Struct({
  rows: Schema.Array(UsagePriceRow),
  error: Schema.NullOr(Schema.String),
  nextId: Schema.Number,
  /** The model the dialog opened for, which gets a new row until some environment prices it. */
  initialModel: Schema.NullOr(Schema.String),
  targets: Schema.Array(PriceTarget),
  /** apps/web's "Apply to" choice; null is every environment. */
  selectedIds: Schema.NullOr(Schema.Array(EnvironmentId)),
  applyMenuOpen: Schema.Boolean,
  /** The last save's outcome in each environment it went to. */
  results: Schema.Array(PriceSaveResult),
});
export type PriceDialog = typeof PriceDialog.Type;

const Answer = Schema.Struct({
  summary: Schema.NullOr(UsageSummary),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

const LimitsAnswer = Schema.Struct({
  source: Schema.NullOr(LimitSource),
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});

export const UsageModel = Schema.Struct({
  days: UsageWindowDays,
  metric: UsageMetric,
  hiddenProviders: Schema.Array(UsageProviderKind),
  providerMenuOpen: Schema.Boolean,
  environmentMenuOpen: Schema.Boolean,
  /** The period or metric select the narrow header shows instead of its segmented controls. */
  headerSelect: Schema.NullOr(Schema.Literals(["period", "metric"])),
  breakdown: Breakdown,
  selectedModel: Schema.NullOr(Schema.String),
  environment: Schema.NullOr(UsageEnvironment),
  timestampFormat: TimestampFormat,
  /** Bumped by Refresh, so each summary stream starts over and skips its kept answer. */
  refreshes: Schema.Number,
  window: Schema.NullOr(UsageSummaryInput),
  /** Each selected environment's answer for the window. */
  answers: Schema.Record(EnvironmentId, Answer),
  /** Bumped by Refresh on the Limits tab, so each environment re-reads its providers. */
  limitsRefreshes: Schema.Number,
  limits: Schema.Record(EnvironmentId, LimitsAnswer),
  limitsNow: Schema.Number,
  openSegment: Schema.NullOr(Schema.String),
  priceDialog: Schema.NullOr(PriceDialog),
  confirmingCredit: Schema.NullOr(
    Schema.Struct({ account: Schema.String, choice: ResetCreditChoiceView }),
  ),
  creditStatus: Schema.NullOr(Schema.Struct({ account: Schema.String, text: Schema.String })),
  /** Each selected environment's usage access context. */
  access: Schema.Record(EnvironmentId, UsageAccessContext),
  /** Agents switched off in the usage access question, by prompt key. */
  accessDeclined: Schema.Array(Schema.String),
});
export type UsageModel = typeof UsageModel.Type;

export const UsageMessage = UiSchema.TaggedEnum({
  PickedPeriod: { days: UsageWindowDays },
  PickedMetric: { metric: UsageMetric },
  RequestedOpenHeaderSelect: { select: Schema.Literals(["period", "metric"]) },
  RequestedCloseHeaderSelect: {},
  RequestedOpenProviderMenu: {},
  RequestedCloseProviderMenu: {},
  PickedProviderMenuItem: { value: Schema.String },
  RequestedOpenEnvironmentMenu: {},
  RequestedCloseEnvironmentMenu: {},
  PickedEnvironmentMenuItem: { value: Schema.String },
  PickedBreakdown: { breakdown: Breakdown },
  PressedModel: { key: Schema.String },
  RequestedCloseModelDialog: {},
  PressedRefresh: {},
  PressedClose: {},
  PressedShortcut: { command: Schema.String },
  ChangedTimestampFormat: { timestampFormat: TimestampFormat },
  SucceededFetchEnvironment: { environment: UsageEnvironment },
  StartedSummary: { key: EnvironmentId },
  LoadedSummary: { key: EnvironmentId, summary: UsageSummary, window: UsageSummaryInput },
  FailedSummary: { key: EnvironmentId, message: Schema.String, window: UsageSummaryInput },
  SettledSummary: { key: EnvironmentId },
  LoadedLimits: { key: EnvironmentId, source: LimitSource, now: Schema.NullOr(Schema.Number) },
  FailedLimits: { key: EnvironmentId, message: Schema.String, now: Schema.Number },
  RequestedOpenSegment: { key: Schema.String },
  RequestedCloseSegment: {},
  PressedSetModelPrice: { model: Schema.String },
  RequestedClosePriceDialog: {},
  PressedAddPriceRow: {},
  PressedRemovePriceRow: { id: Schema.String },
  UpdatedPriceField: { id: Schema.String, field: Schema.String, value: Schema.String },
  PressedDiscardPriceChanges: {},
  SubmittedPrices: {},
  SucceededSavePrices: { environmentId: EnvironmentId },
  FailedSavePrices: { environmentId: EnvironmentId, message: Schema.String },
  LoadedPriceTarget: { target: PriceTarget },
  RequestedOpenApplyMenu: {},
  RequestedCloseApplyMenu: {},
  PickedApplyTo: { value: Schema.String },
  PressedUseCredit: { account: Schema.String, choice: ResetCreditChoiceView },
  RequestedCloseCreditDialog: {},
  PressedConfirmCredit: {},
  CompletedRedeemCredit: { account: Schema.String, status: Schema.String },
  LoadedAccess: { key: EnvironmentId, context: UsageAccessContext },
  ToggledAccess: { key: Schema.String, checked: Schema.Boolean },
  PressedAnswerAccess: { allow: Schema.Boolean },
  SucceededSaveAccess: {},
  FailedSaveAccess: { message: Schema.NullOr(Schema.String) },
});
export type UsageMessage = typeof UsageMessage.Type;

export const UsageEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  RequestedEnvironments: { environmentIds: Schema.NullOr(Schema.Array(EnvironmentId)) },
});
export type UsageEvents = typeof UsageEvents.Type;

/** An environment the Usage page can add up. */
export const UsageEnvironmentChoice = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});

export const UsageProps = Schema.Struct({
  /** The page's own environment, whose usage shows while no environments are listed. */
  primaryEnvironmentId: EnvironmentId,
  /** The connected environments; the picker lists each one. */
  environments: Schema.optional(Schema.Array(UsageEnvironmentChoice)),
  /** The environments whose usage is added up; null is all of them. */
  selectedEnvironmentIds: Schema.optional(Schema.NullOr(Schema.Array(EnvironmentId))),
});
export type UsageProps = typeof UsageProps.Type;

/** The selected environments; every one when nothing is chosen. */
export const selectedKeys = (props: UsageProps): ReadonlyArray<EnvironmentId> => {
  const all = (props.environments ?? []).map((env) => env.environmentId);
  const chosen = props.selectedEnvironmentIds;
  if (chosen === null || chosen === undefined) {
    return all.length === 0 ? [props.primaryEnvironmentId] : all;
  }
  return chosen.filter((key) => all.includes(key));
};
