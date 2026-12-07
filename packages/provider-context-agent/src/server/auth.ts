/**
 * Sign-in to the context-agent app from T3. A ChatGPT or Claude subscription adds an account
 * through the app's own OAuth login; an OpenAI-compatible endpoint is registered by its address
 * and key. The app keeps every credential: T3 relays the login and passes a key on once.
 *
 * @module provider-context-agent/server/auth
 */
import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { engineMcpUrl } from "./engineMcpServer.ts";
import { normalizeAppUrl, REQUEST_TIMEOUT } from "./status.ts";

const SUBSCRIPTION_NAMES = { openai: "ChatGPT", anthropic: "Claude" } as const;
type Subscription = keyof typeof SUBSCRIPTION_NAMES;
const isSubscription = Schema.is(Schema.Literals(["openai", "anthropic"]));
const COMPATIBLE = "openai-compatible";

export const CONTEXT_AGENT_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "openai",
    name: "ChatGPT",
    description: "Add a ChatGPT subscription account to the context-agent app.",
    type: "agent",
  },
  {
    id: "anthropic",
    name: "Claude",
    description: "Add a Claude subscription account to the context-agent app.",
    type: "agent",
  },
  {
    id: COMPATIBLE,
    name: "OpenAI-compatible endpoint",
    description: "Register a server that speaks the OpenAI API by its address and key.",
    type: "credentials",
  },
];

/** Where an add-account login stands, as `/api/accounts` answers it. */
const AccountLogin = Schema.TaggedUnion({
  idle: {},
  completed: {},
  pending: { authorizationUrl: Schema.String },
  error: { error: Schema.String },
});
const SubscriptionAccounts = Schema.fromJsonString(
  Schema.Struct({
    profiles: Schema.Array(Schema.Struct({ id: Schema.String })),
    login: AccountLogin,
  }),
);
type SubscriptionAccounts = typeof SubscriptionAccounts.Type;
const decodeAccounts = Schema.decodeUnknownOption(SubscriptionAccounts);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const decodeCurrentProvider = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ provider: Schema.String })),
);

/** What the user reads for each refusal a sign-in step can meet. */
const REFUSALS: Readonly<Record<string, string>> = {
  invalid_callback_url: "This is not the address the browser ended on after this sign-in.",
  callback_state_mismatch:
    "This address belongs to another sign-in. Copy the address of the latest one.",
  login_not_pending: "This sign-in is no longer waiting. Start again.",
  login_already_completed: "This sign-in has already finished.",
  login_in_progress: "Another account is being added in the context-agent app. Finish it first.",
  login_denied: "The provider declined the sign-in.",
  account_login_failed: "The context-agent app could not finish the sign-in. Start again.",
  account_store_unavailable: "The context-agent app could not read its accounts. Try again.",
  invalid_settings: "Check the endpoint's base URL.",
  keychain_failed: "The context-agent app could not save the key in this computer's keychain.",
  settings_partially_saved:
    "The context-agent app saved only part of the endpoint. Check it in the app's accounts.",
  settings_unavailable: "The context-agent app could not save its settings. Try again.",
};

const COMPATIBLE_FIELDS = [
  { name: "label", label: "Name", secret: false },
  { name: "baseUrl", label: "Base URL", secret: false },
  { name: "apiKey", label: "API key (leave empty if the server needs none)", secret: true },
];

export interface ContextAgentAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly appUrl: string;
  readonly httpClient: HttpClient.HttpClient;
  /** Runs once a sign-in or sign-out changed what the app runs on, to refresh the snapshot. */
  readonly onChanged: Effect.Effect<void>;
  /** How often a pending login is read again; one second unless a test says otherwise. */
  readonly pollInterval?: Duration.Input;
}

/**
 * The provider's sign-in controller. Adding an account changes nothing a running thread uses, so
 * starting one neither stops the provider's threads nor holds new ones back; signing out ends the
 * account the app runs on, and that stops them as T3 always does.
 */
export const makeContextAgentAuth = Effect.fn("makeContextAgentAuth")(function* (
  options: ContextAgentAuthOptions,
) {
  const appUrl = normalizeAppUrl(options.appUrl);
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: options.instanceId, operation, detail });

  /** The app's answer to one request: its status and body. No request detail is kept on failure. */
  const call = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    options.httpClient.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => ({ status: response.status, text })),
      ),
      Effect.scoped,
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError(() =>
        failure(operation, "The context-agent app is not reachable. Start the app and try again."),
      ),
    );
  const refused = (operation: string, text: string) =>
    failure(
      operation,
      Option.match(decodeRefusal(text), {
        onNone: () => "The context-agent app refused this request.",
        onSome: ({ error }) =>
          REFUSALS[error] ?? `The context-agent app refused this request (${error}).`,
      }),
    );
  const post = (operation: string, path: string, body: object) =>
    call(
      operation,
      HttpClientRequest.post(`${appUrl}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
    ).pipe(
      Effect.flatMap((answer) =>
        answer.status === 200
          ? Effect.succeed(answer.text)
          : Effect.fail(refused(operation, answer.text)),
      ),
    );
  const accountsView = (operation: string, text: string) =>
    Effect.fromOption(decodeAccounts(text), () =>
      failure(operation, "The context-agent app answered its accounts in an unknown form."),
    );
  const accounts = (provider: Subscription) =>
    call("start", HttpClientRequest.get(`${appUrl}/api/accounts?provider=${provider}`)).pipe(
      Effect.flatMap((answer) =>
        answer.status === 200
          ? accountsView("start", answer.text)
          : Effect.fail(refused("start", answer.text)),
      ),
    );
  const accountCommand = (operation: string, body: object) =>
    post(operation, "/api/accounts", body).pipe(
      Effect.flatMap((text) => accountsView(operation, text)),
    );

  /** How a login the app no longer waits on ended, as a failure when it did not add the account. */
  const settledLogin = (provider: Subscription, view: SubscriptionAccounts) => {
    const name = SUBSCRIPTION_NAMES[provider];
    switch (view.login._tag) {
      case "completed":
        return Effect.void;
      case "error":
        return Effect.fail(
          failure(
            "start",
            view.login.error === "credential_unavailable"
              ? `The context-agent app could not save the ${name} account in this computer's keychain.`
              : `The ${name} sign-in failed. Start again.`,
          ),
        );
      default:
        return Effect.fail(
          failure("start", `The ${name} sign-in was stopped in the context-agent app.`),
        );
    }
  };

  const addSubscription = Effect.fnUntraced(function* (
    provider: Subscription,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const name = SUBSCRIPTION_NAMES[provider];
    // The app names each account; the user can rename it there later.
    const label = `${name} ${(yield* accounts(provider)).profiles.length + 1}`;
    const started = yield* accountCommand("start", { provider, intent: "add", label });
    if (started.login._tag !== "pending") return yield* settledLogin(provider, started);
    const url = started.login.authorizationUrl;
    const waited = Effect.gen(function* () {
      yield* context.setInteraction(
        {
          type: "browser",
          id: context.flowId,
          url,
          requiresConsent: false,
          acceptsCallback: true,
        },
        undefined,
        (callbackUrl) =>
          accountCommand("complete", { provider, intent: "complete", callbackUrl }).pipe(
            Effect.asVoid,
          ),
      );
      return yield* accounts(provider).pipe(
        Effect.repeat({
          schedule: Schedule.spaced(options.pollInterval ?? "1 second"),
          until: (view) => view.login._tag !== "pending",
        }),
      );
    }).pipe(
      // A sign-in cancelled, expired or failed here must not leave the app waiting on it.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : post("cancel", "/api/accounts", { provider, intent: "cancel" }).pipe(Effect.ignore),
      ),
    );
    yield* settledLogin(provider, yield* waited);
    yield* context.verifying;
  });

  const registerEndpoint = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    // The key travels over plain HTTP, so only to an app on this machine.
    if (Option.isNone(engineMcpUrl(appUrl)))
      return yield* failure(
        "start",
        "A key is passed only to a context-agent app on this machine. Register the endpoint where the app runs.",
      );
    // The flow posts each submitted form and hands the app's answer back to it, so a refused
    // endpoint can be corrected and sent again. Waking the form with the answer runs it to its
    // end at once, before the flow finishes and interrupts any response still running.
    const submissions = yield* Queue.unbounded<{
      readonly body: object;
      readonly answered: Deferred.Deferred<void, ProviderSetupError>;
    }>();
    yield* context.setInteraction(
      { type: "credentials", id: context.flowId, fields: COMPATIBLE_FIELDS },
      (response) =>
        Effect.gen(function* () {
          if (response.type !== "credentials") return;
          const label = response.values.label?.trim() ?? "";
          const baseUrl = response.values.baseUrl?.trim() ?? "";
          const apiKey = response.values.apiKey?.trim() ?? "";
          if (baseUrl === "") return yield* failure("respond", "Enter the endpoint's base URL.");
          const answered = yield* Deferred.make<void, ProviderSetupError>();
          yield* Queue.offer(submissions, {
            body: {
              provider: COMPATIBLE,
              intent: "create",
              ...(label === "" ? {} : { label }),
              baseUrl,
              apiKey: apiKey === "" ? null : apiKey,
            },
            answered,
          });
          yield* Deferred.await(answered);
        }),
    );
    yield* Queue.take(submissions).pipe(
      Effect.flatMap(({ body, answered }) =>
        post("respond", "/api/accounts", body).pipe(
          Effect.exit,
          Effect.tap((exit) => Deferred.done(answered, Exit.asVoid(exit))),
        ),
      ),
      Effect.repeat({ until: Exit.isSuccess }),
    );
    yield* context.verifying;
  });

  const flow = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: `context-agent:${appUrl}` },
    methods: Effect.succeed(CONTEXT_AGENT_AUTH_METHODS),
    authenticate: Effect.fn("ContextAgentAuth.authenticate")(function* (
      methodId: string,
      context: ProviderAuthFlow.ProviderAuthFlowContext,
    ) {
      if (isSubscription(methodId)) yield* addSubscription(methodId, context);
      else if (methodId === COMPATIBLE) yield* registerEndpoint(context);
      else return yield* failure("start", "The context-agent app has no such sign-in.");
      yield* options.onChanged;
    }),
    logout: Effect.gen(function* () {
      const answer = yield* call("logout", HttpClientRequest.get(`${appUrl}/api/auth`));
      if (answer.status !== 200) return yield* refused("logout", answer.text);
      const current = Option.getOrUndefined(decodeCurrentProvider(answer.text))?.provider;
      if (!isSubscription(current))
        return yield* failure(
          "logout",
          "The context-agent app runs on an OpenAI-compatible endpoint, which has no sign-in to end. Remove it from the app's accounts instead.",
        );
      yield* post("logout", "/api/auth", { intent: "logout", provider: current });
      yield* options.onChanged;
      return `Signed out of ${SUBSCRIPTION_NAMES[current]} in the context-agent app.`;
    }),
  });
  const { start } = flow;
  const controller: ProviderAuthController = {
    ...Struct.omit(flow, ["withAccess", "isChangingCredentials"]),
    start: (owner, _stopSessions, methodId, returnUrl, callbackMode) =>
      start(owner, Effect.void, methodId, returnUrl, callbackMode),
  };
  return controller;
});
