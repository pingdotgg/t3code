import * as UiSchema from "effect/ui/UiSchema";
import {
  ProviderConsumeResetCreditInput,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ServerProvider } from "@t3tools/contracts/server";
import { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import { UsageProviderKind } from "@t3tools/contracts/usage";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";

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
/** apps/web UsageLimitsPooled's own key, so both apps keep the same choice. */
export const showOtherModelsPreference = storedJson(
  "t3code:usage-limits:show-other-models",
  Schema.Boolean,
);
export const DEFAULT_USAGE_PREFERENCES: typeof UsagePreferences.Type = {
  metric: "limits",
  windowDays: 30,
};

/**
 * apps/web's saveUsagePagePreferences: writes only the fields picked here, over what storage holds
 * now, so a filter another tab saved meanwhile stays.
 */
export const SaveUsagePreferences = Command.make(
  "t3/usage/SaveUsagePreferences",
  {
    args: {
      patch: Schema.Struct({
        metric: Schema.optionalKey(UsageMetric),
        windowDays: Schema.optionalKey(UsageWindowDays),
        hiddenProviders: Schema.optionalKey(Schema.Array(UsageProviderKind)),
      }),
    },
  },
  ({ patch }) =>
    Effect.gen(function* () {
      const current = Option.getOrElse(
        yield* usagePreferences.get,
        () => DEFAULT_USAGE_PREFERENCES,
      );
      yield* usagePreferences.set({ ...current, ...patch });
      return Component.noop;
    }),
);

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
  /** The row holding focus: a price it is still missing waits until focus leaves it. */
  editingRowId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PriceDialog = typeof PriceDialog.Type;

export const UsageModel = Schema.Struct({
  days: UsageWindowDays,
  metric: UsageMetric,
  hiddenProviders: Schema.Array(UsageProviderKind),
  providerMenuOpen: Schema.Boolean,
  environmentMenuOpen: Schema.Boolean,
  /** The environments' order when the picker opened, so a pin does not move a row. */
  environmentOrder: Schema.Array(EnvironmentId),
  /** The picker's highlighted row, which the thread pin shortcut pins. */
  environmentHighlight: Schema.NullOr(Schema.String),
  /** The period or metric select the narrow header shows instead of its segmented controls. */
  headerSelect: Schema.NullOr(Schema.Literals(["period", "metric"])),
  breakdown: Breakdown,
  selectedModel: Schema.NullOr(Schema.String),
  /** Refresh was pressed: summaries skip their kept answer from then on. */
  refreshed: Schema.Boolean,
  /** The Limits tab has asked each provider to read its limits again. */
  limitsRefreshed: Schema.Boolean,
  openSegment: Schema.NullOr(Schema.String),
  priceDialog: Schema.NullOr(PriceDialog),
  confirmingCredit: Schema.NullOr(
    Schema.Struct({
      account: Schema.String,
      /** The environment the account's agent runs in, which takes the credit. */
      environmentId: EnvironmentId,
      choice: ResetCreditChoiceView,
    }),
  ),
  creditStatus: Schema.NullOr(Schema.Struct({ account: Schema.String, text: Schema.String })),
  /** The reset last confirmed, which alone reads "Using…" while it runs. */
  redeemingCredit: Schema.NullOr(Schema.Struct({ account: Schema.String, key: Schema.String })),
  revealedEmails: Schema.Array(Schema.String),
  /** apps/web's "Other models": Antigravity's untouched Claude and GPT windows are listed too. */
  showOtherModels: Schema.Boolean,
  /** The provider whose Limits menu is open. */
  limitsMenu: Schema.NullOr(Schema.String),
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
  HighlightedEnvironmentRow: { value: Schema.NullOr(Schema.String) },
  PickedEnvironmentMenuItem: { value: Schema.String },
  PressedPinEnvironment: { environmentId: EnvironmentId, pinned: Schema.Boolean },
  CompletedPinEnvironment: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  PickedBreakdown: { breakdown: Breakdown },
  PressedModel: { key: Schema.String },
  RequestedCloseModelDialog: {},
  PressedRefresh: {},
  PressedClose: {},
  PressedShortcut: { command: Schema.String },
  RequestedOpenSegment: { key: Schema.String },
  RequestedCloseSegment: {},
  PressedSetModelPrice: { model: Schema.String },
  RequestedClosePriceDialog: {},
  FocusedPriceRow: { id: Schema.String },
  LeftPriceRow: { id: Schema.String },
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
  ToggledRevealEmail: { account: Schema.String },
  RequestedOpenLimitsMenu: { driver: Schema.String },
  RequestedCloseLimitsMenu: {},
  ToggledOtherModels: {},
  PressedUseCredit: {
    account: Schema.String,
    environmentId: EnvironmentId,
    choice: ResetCreditChoiceView,
  },
  RequestedCloseCreditDialog: {},
  PressedConfirmCredit: {},
  CompletedRedeemCredit: { account: Schema.String, status: Schema.String },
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
  /** Pinned on this device: first in the picker, under a separator from the rest. */
  pinned: Schema.optional(Schema.Boolean),
  /** Saved but not connected: listed, as apps/web's, and never read. */
  offline: Schema.optional(Schema.Boolean),
});

export const UsageProps = Schema.Struct({
  /** The page's own environment, whose usage shows while no environments are listed. */
  primaryEnvironmentId: EnvironmentId,
  /** The saved environments, offline ones too; the picker lists each one. */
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

/** The selected environments that are connected, the only ones a read can reach. */
export const connectedSelectedKeys = (props: UsageProps): ReadonlyArray<EnvironmentId> => {
  const offline = new Set(
    (props.environments ?? []).flatMap((env) => (env.offline === true ? [env.environmentId] : [])),
  );
  return selectedKeys(props).filter((key) => !offline.has(key));
};
