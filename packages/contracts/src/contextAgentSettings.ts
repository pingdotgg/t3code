/**
 * The context-agent app's settings as T3 shows and changes them. The app keeps every setting,
 * account and key: T3 relays reads and commands and stores none of them.
 *
 * Accounts are the first part: the subscription accounts, the OpenAI-compatible endpoints with the
 * models registered on them, and the model the app runs when a client names none.
 */
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";

export const CONTEXT_AGENT_SETTINGS_WS_METHODS = {
  subscribeAccounts: "contextAgent.subscribeAccounts",
  accountCommand: "contextAgent.accountCommand",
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
