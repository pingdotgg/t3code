/**
 * The context-agent app's settings as T3 shows and changes them: its accounts, endpoints and
 * default model, then its own settings. The app keeps every setting, account and key; T3 relays
 * reads and commands and stores none of them.
 */
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

export const CONTEXT_AGENT_SETTINGS_WS_METHODS = {
  subscribeAccounts: "contextAgent.subscribeAccounts",
  accountCommand: "contextAgent.accountCommand",
  subscribeAppSettings: "contextAgent.subscribeAppSettings",
  appSettingsCommand: "contextAgent.appSettingsCommand",
} as const;

export const ContextAgentSubscribeAccountsInput = Schema.Struct({ instanceId: ProviderInstanceId });
export type ContextAgentSubscribeAccountsInput = typeof ContextAgentSubscribeAccountsInput.Type;

/** A provider the app signs in to with a subscription account. */
export const ContextAgentSubscriptionProvider = Schema.Literals(["openai", "anthropic"]);
export type ContextAgentSubscriptionProvider = typeof ContextAgentSubscriptionProvider.Type;

/** Every provider the app runs models of; an OpenAI-compatible one is an endpoint the user named. */
export const ContextAgentAccountProvider = Schema.Literals([
  "openai",
  "anthropic",
  "openai-compatible",
]);
export type ContextAgentAccountProvider = typeof ContextAgentAccountProvider.Type;

export const ContextAgentSubscriptionAccount = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** Runs on its provider use this account. */
  selected: Schema.Boolean,
});
export type ContextAgentSubscriptionAccount = typeof ContextAgentSubscriptionAccount.Type;

export const ContextAgentSubscription = Schema.Struct({
  provider: ContextAgentSubscriptionProvider,
  accounts: Schema.Array(ContextAgentSubscriptionAccount),
});
export type ContextAgentSubscription = typeof ContextAgentSubscription.Type;

/** The `reasoning_effort` values a model offers, and the one a conversation starts on. */
export const ContextAgentReasoningLevels = Schema.Struct({
  options: Schema.Array(Schema.String),
  default: Schema.optionalKey(Schema.String),
});
export type ContextAgentReasoningLevels = typeof ContextAgentReasoningLevels.Type;

/** A model the user registered on an endpoint, with the limits the endpoint may not report. */
export const ContextAgentEndpointModel = Schema.Struct({
  id: Schema.String,
  contextWindow: Schema.Int,
  /** Tokens a request keeps free for the reply; null when the output is unlimited. */
  outputBudget: Schema.NullOr(Schema.Int),
  toolCalling: Schema.Boolean,
  /** Absent until the endpoint's model list suggested it or the user set it. */
  imageInput: Schema.optionalKey(Schema.Boolean),
  /** The efforts the endpoint's model list published for it. */
  publishedReasoning: Schema.optionalKey(ContextAgentReasoningLevels),
  /** The efforts the user wrote; they replace the published ones. */
  userReasoning: Schema.optionalKey(ContextAgentReasoningLevels),
});
export type ContextAgentEndpointModel = typeof ContextAgentEndpointModel.Type;

/** An OpenAI-compatible server registered like an account: a name, an address and a key. */
export const ContextAgentEndpoint = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  baseUrl: Schema.String,
  /** The key itself never leaves the app's keychain. */
  hasApiKey: Schema.Boolean,
  /** New OpenAI-compatible runs use this endpoint. */
  selected: Schema.Boolean,
  models: Schema.Array(ContextAgentEndpointModel),
});
export type ContextAgentEndpoint = typeof ContextAgentEndpoint.Type;

/** A model the app can run when a client names none; an endpoint's names its endpoint. */
export const ContextAgentDefaultModelChoice = Schema.Struct({
  provider: ContextAgentAccountProvider,
  /** The endpoint it is registered on; null for a subscription's model. */
  endpointId: Schema.NullOr(Schema.String),
  model: Schema.String,
  displayName: Schema.String,
  reasoningEfforts: Schema.Array(Schema.String),
  defaultReasoningEffort: Schema.String,
});
export type ContextAgentDefaultModelChoice = typeof ContextAgentDefaultModelChoice.Type;

/** The model the app runs when a client names none: Zed, the CLI, and roles left unset. */
export const ContextAgentDefaultModel = Schema.Struct({
  provider: ContextAgentAccountProvider,
  endpointId: Schema.NullOr(Schema.String),
  model: Schema.String,
  reasoningEffort: Schema.String,
});
export type ContextAgentDefaultModel = typeof ContextAgentDefaultModel.Type;

export const ContextAgentAccounts = Schema.Struct({
  subscriptions: Schema.Array(ContextAgentSubscription),
  endpoints: Schema.Array(ContextAgentEndpoint),
  /** Null until one is chosen. */
  defaultModel: Schema.NullOr(ContextAgentDefaultModel),
  /** A signed-out subscription offers none. */
  defaultModelChoices: Schema.Array(ContextAgentDefaultModelChoice),
});
export type ContextAgentAccounts = typeof ContextAgentAccounts.Type;

/**
 * The accounts as the app last answered them, one update per change. `Unreachable`: the app did
 * not answer, so nothing can be listed or changed until it runs. `UnknownInstance`: no
 * context-agent provider instance has this id.
 */
export const ContextAgentAccountsUpdate = Schema.TaggedUnion({
  Available: { accounts: ContextAgentAccounts },
  Unreachable: {},
  UnknownInstance: {},
});
export type ContextAgentAccountsUpdate = typeof ContextAgentAccountsUpdate.Type;

/** A model to register on an endpoint, or the new limits of one registered there. */
export const ContextAgentEndpointModelInput = Schema.Struct({
  id: Schema.String,
  contextWindow: Schema.Int,
  outputBudget: Schema.NullOr(Schema.Int),
  toolCalling: Schema.Boolean,
  /** Absent leaves it unset, so the endpoint's model list may still suggest it. */
  imageInput: Schema.optionalKey(Schema.Boolean),
  /** Absent keeps the user's efforts; null removes them, so the published ones apply. */
  userReasoning: Schema.optionalKey(Schema.NullOr(ContextAgentReasoningLevels)),
});
export type ContextAgentEndpointModelInput = typeof ContextAgentEndpointModelInput.Type;

/**
 * What a client asks of the app's accounts. Adding a subscription account or an endpoint is the
 * provider's sign-in, which T3 already shows; these change what is there.
 */
export const ContextAgentAccountCommand = Schema.TaggedUnion({
  /** Runs on its provider use this account or endpoint from then on. */
  SelectAccount: { provider: ContextAgentAccountProvider, accountId: Schema.String },
  RenameAccount: {
    provider: ContextAgentAccountProvider,
    accountId: Schema.String,
    label: Schema.String,
  },
  RemoveAccount: { provider: ContextAgentAccountProvider, accountId: Schema.String },
  /**
   * Moves an endpoint or gives it a new key. Absent keeps the stored key; null removes it. A key
   * goes only to an app on the same machine as T3's server.
   */
  ConnectEndpoint: {
    endpointId: Schema.String,
    baseUrl: Schema.String,
    apiKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  },
  SaveEndpointModel: { endpointId: Schema.String, model: ContextAgentEndpointModelInput },
  RemoveEndpointModel: { endpointId: Schema.String, modelId: Schema.String },
  /** Sends the model one small request through the endpoint. */
  TestEndpointModel: { endpointId: Schema.String, modelId: Schema.String },
  /** Reads the models the endpoint lists, as suggestions for registering one. */
  DiscoverEndpointModels: { endpointId: Schema.String },
  /** An endpoint's model also makes its endpoint the selected one. */
  SelectDefaultModel: {
    provider: ContextAgentAccountProvider,
    endpointId: Schema.NullOr(Schema.String),
    model: Schema.String,
    reasoningEffort: Schema.String,
  },
});
export type ContextAgentAccountCommand = typeof ContextAgentAccountCommand.Type;

export const ContextAgentAccountCommandInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  command: ContextAgentAccountCommand,
});
export type ContextAgentAccountCommandInput = typeof ContextAgentAccountCommandInput.Type;

/** A model an endpoint lists, with what it says about the model. */
export const ContextAgentDiscoveredModel = Schema.Struct({
  id: Schema.String,
  imageInput: Schema.optionalKey(Schema.Boolean),
  contextWindow: Schema.optionalKey(Schema.Int),
  reasoning: Schema.optionalKey(ContextAgentReasoningLevels),
});
export type ContextAgentDiscoveredModel = typeof ContextAgentDiscoveredModel.Type;

/**
 * What a command did. A change answers `Changed`; the accounts subscription carries the result.
 * A test answers `Tested` once the model replied, and discovery the models the endpoint lists.
 */
export const ContextAgentAccountCommandResult = Schema.TaggedUnion({
  Changed: {},
  Tested: {},
  Discovered: { models: Schema.Array(ContextAgentDiscoveredModel) },
});
export type ContextAgentAccountCommandResult = typeof ContextAgentAccountCommandResult.Type;

/**
 * Why an account command did nothing. `unknown_instance`: no context-agent provider instance has
 * this id. `unreachable`: the app did not answer. `not_loopback`: a key was not sent, because the
 * app is not on this machine. `refused`: the app refused; the message says why.
 */
export class ContextAgentAccountError extends Schema.TaggedError<ContextAgentAccountError>()(
  "ContextAgentAccountError",
  {
    reason: Schema.Literals(["unknown_instance", "unreachable", "not_loopback", "refused"]),
    message: Schema.String,
  },
) {}

export const ContextAgentSubscribeAppSettingsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ContextAgentSubscribeAppSettingsInput =
  typeof ContextAgentSubscribeAppSettingsInput.Type;

/**
 * A model the app runs for a role, as the app stores it. `account` names the subscription account
 * the model runs on, or null to follow the provider's account in use; an OpenAI-compatible model
 * names the endpoint it is registered on.
 */
export const ContextAgentModelSelection = Schema.Struct({
  provider: ContextAgentAccountProvider,
  account: Schema.NullOr(Schema.String),
  model: Schema.String,
  reasoningEffort: Schema.String,
});
export type ContextAgentModelSelection = typeof ContextAgentModelSelection.Type;

/** The roles a Goal's board runs: writing the Plan, carrying out a card, and judging the result. */
export const ContextAgentGoalRole = Schema.Literals(["planner", "executor", "verifier"]);
export type ContextAgentGoalRole = typeof ContextAgentGoalRole.Type;

/** A project the app has, in the order its Goals' cards get free slots. */
export const ContextAgentOrderedProject = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The project's folder, which tells apart projects of the same name. */
  root: Schema.String,
});
export type ContextAgentOrderedProject = typeof ContextAgentOrderedProject.Type;

/** How the app runs Goals on a board, and the models it runs them and skill searches with. */
export const ContextAgentGoalSettings = Schema.Struct({
  /** Cards of every Goal that run at once: the number set, or null for the machine's default. */
  concurrency: Schema.NullOr(Schema.Int),
  /** The number the app runs now, the machine's default when none is set. */
  effectiveConcurrency: Schema.Int,
  /** The most cards the app runs at once. */
  concurrencyLimit: Schema.Int,
  /** The projects the app shows, the first one's cards first. */
  projectOrder: Schema.Array(ContextAgentOrderedProject),
  /** Each role's model; null runs the role on the app's default model. */
  roleModels: Schema.Struct({
    planner: Schema.NullOr(ContextAgentModelSelection),
    executor: Schema.NullOr(ContextAgentModelSelection),
    verifier: Schema.NullOr(ContextAgentModelSelection),
  }),
  /** The model that picks the skills a search found for the task; null leaves the search's order. */
  skillRouterModel: Schema.NullOr(ContextAgentModelSelection),
  /** The model that reads a project's repeated corrections and failures; null runs the default. */
  improvementModel: Schema.NullOr(ContextAgentModelSelection),
});
export type ContextAgentGoalSettings = typeof ContextAgentGoalSettings.Type;

/** The app's own settings, which apply to every project and client. */
export const ContextAgentAppSettings = Schema.Struct({
  goals: ContextAgentGoalSettings,
});
export type ContextAgentAppSettings = typeof ContextAgentAppSettings.Type;

/**
 * The app's settings as it last answered them, one update per change. `Unreachable` and
 * `UnknownInstance` mean what they mean for the accounts.
 */
export const ContextAgentAppSettingsUpdate = Schema.TaggedUnion({
  Available: { settings: ContextAgentAppSettings },
  Unreachable: {},
  UnknownInstance: {},
});
export type ContextAgentAppSettingsUpdate = typeof ContextAgentAppSettingsUpdate.Type;

/** What a client changes in the app's settings; the settings subscription carries the result. */
export const ContextAgentAppSettingsCommand = Schema.TaggedUnion({
  /** Null goes back to the machine's default. */
  SetConcurrency: { concurrency: Schema.NullOr(Schema.Int) },
  /** Puts the project in front of `before`, or last when it is null. */
  MoveProject: { projectId: Schema.String, before: Schema.NullOr(Schema.String) },
  /** Null runs the role on the app's default model. */
  SetRoleModel: {
    role: ContextAgentGoalRole,
    selection: Schema.NullOr(ContextAgentModelSelection),
  },
  /** Null turns skill picking off. */
  SetSkillRouterModel: { selection: Schema.NullOr(ContextAgentModelSelection) },
  /** Null reads improvements with the app's default model. */
  SetImprovementModel: { selection: Schema.NullOr(ContextAgentModelSelection) },
});
export type ContextAgentAppSettingsCommand = typeof ContextAgentAppSettingsCommand.Type;

export const ContextAgentAppSettingsCommandInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  command: ContextAgentAppSettingsCommand,
});
export type ContextAgentAppSettingsCommandInput = typeof ContextAgentAppSettingsCommandInput.Type;

/**
 * Why a settings command did nothing. The reasons are the account commands': no such instance,
 * a silent app, a key kept from an app on another machine, or the app's refusal.
 */
export class ContextAgentAppSettingsError extends Schema.TaggedError<ContextAgentAppSettingsError>()(
  "ContextAgentAppSettingsError",
  {
    reason: Schema.Literals(["unknown_instance", "unreachable", "not_loopback", "refused"]),
    message: Schema.String,
  },
) {}
