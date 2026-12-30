import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { withCodexAppServerClient } from "./CodexProvider.ts";

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  { id: "chatgpt", name: "ChatGPT account", description: null, type: "agent" },
  // A remote client defaults to a device code, which some accounts refuse; it can pick this instead.
  { id: "chatgpt-browser", name: "Browser sign-in", description: null, type: "agent" },
  { id: "apiKey", name: "API key", description: null, type: "credentials" },
];

const isSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const isRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);
const SIGN_IN_URL = /^https?:\/\//i;
// Codex's text when the OpenAI auth server refuses device-code sign-in for this account or server.
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
  "ChatGPT refused device code sign-in. Choose Browser sign-in or an API key. Turn on device code sign-in for Codex in ChatGPT security settings to use a device code.";

function isLoopback(url: URL) {
  return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

type LoginCompleted = CodexSchema.V2AccountLoginCompletedNotification;

// Codex also reports a failure when its account check fails after it saved the account. Texts
// that start like these come from the steps before the save.
const mayHaveSaved = ({ success, error }: LoginCompleted) =>
  success || !/^(Login|device) /.test(error ?? "");

/**
 * Sign-in for a Codex instance that uses the user's own Codex CLI login. Each flow starts its own
 * short-lived `codex app-server` and drives `account/login/*`, so the CLI keeps owning auth.json.
 */
export const makeCodexCliAuth = Effect.fn("makeCodexCliAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that share this key share one Codex home, so one sign-in affects all of them. */
  readonly credentialKey: string;
  readonly launch: {
    readonly binaryPath: string;
    readonly homePath?: string | undefined;
    readonly launchArgs?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv | undefined;
  };
  /** Runs after Codex confirms a sign-in or sign-out, to refresh the provider snapshot. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const browserCallback = (authUrl: string) => {
    const params = URL.parse(authUrl)?.searchParams;
    const state = params?.get("state");
    const redirect = URL.parse(params?.get("redirect_uri") ?? "");
    if (!state || !redirect || !isLoopback(redirect)) return undefined;

    const failed = () =>
      failure("complete", "Could not deliver the sign-in to Codex. Start again.");
    return Effect.fnUntraced(
      function* (value: string) {
        let current = yield* Effect.try({
          try: () => oauthCallbackUrl(value, redirect.href, state),
          catch: () =>
            failure("complete", "This redirect URL does not belong to the active Codex sign-in."),
        });
        const client = HttpClient.withScope(yield* HttpClient.HttpClient);
        // Codex finishes login on /success. Only follow redirects on its own listener.
        for (let hop = 0; hop < 4; hop++) {
          const { status, headers } = yield* client
            .get(current)
            .pipe(Effect.scoped, Effect.mapError(failed));
          if (status >= 200 && status < 300) return;
          if (status < 300 || status >= 400 || !headers.location) break;
          const next = URL.parse(headers.location, current.href);
          if (!next || !isLoopback(next) || next.port !== redirect.port) break;
          current = next;
        }
        return yield* failed();
      },
      (effect) =>
        effect.pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          // Both the callback and the success URL contain credentials.
          Effect.withTracerEnabled(false),
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(failed()) }),
        ),
    );
  };

  const openClient = (operation: string) =>
    withCodexAppServerClient({ ...options.launch, cwd: process.cwd() }).pipe(
      Effect.map(({ client }) => client),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((cause) =>
        isSpawnError(cause)
          ? failure(operation, "Codex is not installed. Install Codex, then sign in.", cause)
          : failure(operation, "Could not start Codex. Try again.", cause),
      ),
    );

  const stopped = (client: CodexClient.CodexAppServerClient["Service"]) =>
    client.awaitTermination.pipe(
      Effect.mapError((cause) =>
        failure("start", "Codex stopped before sign-in finished. Start again.", cause),
      ),
    );

  const loginFailure = (message: string | null | undefined, cause: unknown) =>
    message && DEVICE_CODE_DISABLED.test(message)
      ? failure("start", DEVICE_CODE_DISABLED_DETAIL, cause)
      : failure("start", "Codex could not finish ChatGPT sign-in. Start again.", cause);

  const confirm = Effect.fnUntraced(function* (
    client: CodexClient.CodexAppServerClient["Service"],
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    yield* context.verifying;
    const read = yield* client
      .request("account/read", { refreshToken: false })
      .pipe(
        Effect.mapError((cause) =>
          failure("verify", "Codex could not confirm the sign-in. Try again.", cause),
        ),
      );
    if (!read.account)
      return yield* failure("verify", "Codex did not report a signed-in account. Start again.");
    yield* options.onChanged;
  });

  const signInWithChatGpt = Effect.fnUntraced(function* (
    client: CodexClient.CodexAppServerClient["Service"],
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    // Register before starting: Codex may report completion before the start response is read.
    const completions = yield* Queue.unbounded<LoginCompleted>();
    yield* client.handleServerNotification("account/login/completed", (notification) =>
      Queue.offer(completions, notification).pipe(Effect.asVoid),
    );
    // Only a client on this machine (server mode) reaches the CLI's localhost callback itself;
    // other clients use a device code unless they chose browser sign-in and paste the redirect.
    const browser = methodId === "chatgpt-browser" || context.callbackMode === "server";
    const startLogin = (type: "chatgpt" | "chatgptDeviceCode") =>
      client
        .request("account/login/start", { type })
        .pipe(
          Effect.mapError((cause) =>
            loginFailure(isRequestError(cause) ? cause.errorMessage : null, cause),
          ),
        );
    // ChatGPT refuses device codes until the account turns them on; browser sign-in with a
    // pasted redirect works from any device.
    const started = yield* browser
      ? startLogin("chatgpt")
      : startLogin("chatgptDeviceCode").pipe(
          Effect.catchIf(
            (error) => error.detail === DEVICE_CODE_DISABLED_DETAIL,
            () => startLogin("chatgpt"),
          ),
        );
    if (started.type !== "chatgpt" && started.type !== "chatgptDeviceCode")
      return yield* failure("start", "Codex returned an unexpected sign-in response.");
    const { loginId } = started;
    const awaitCompletion = Effect.gen(function* () {
      while (true) {
        const notification = yield* Queue.take(completions);
        if (notification.loginId == null || notification.loginId === loginId) return notification;
      }
    });
    let pending = true;
    yield* Effect.addFinalizer(() =>
      pending
        ? client.request("account/login/cancel", { loginId }).pipe(
            // Codex also answers "canceled" between saving the account and reporting it, so only
            // its report shows that nothing was saved.
            Effect.flatMap(({ status }) =>
              status === "canceled"
                ? Effect.map(awaitCompletion, mayHaveSaved)
                : Effect.succeed(true),
            ),
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => true),
            Effect.flatMap((saved) => (saved ? context.credentialsChanged : Effect.void)),
            Effect.ignore,
          )
        : Effect.void,
    );

    const url = started.type === "chatgpt" ? started.authUrl : started.verificationUrl;
    if (!SIGN_IN_URL.test(url))
      return yield* failure("start", "Codex returned an invalid sign-in link.");
    if (started.type === "chatgpt") {
      const complete = context.callbackMode === "server" ? undefined : browserCallback(url);
      yield* context.setInteraction(
        {
          type: "browser",
          id: "browser",
          url,
          requiresConsent: false,
          acceptsCallback: complete !== undefined,
        },
        undefined,
        complete,
      );
    } else {
      const userCode = started.userCode.trim();
      if (!userCode || userCode.length > 256)
        return yield* failure("start", "Codex returned an invalid device code.");
      yield* context.setInteraction({ type: "deviceCode", id: "deviceCode", url, userCode });
    }

    // `pending` stays set until the release is done, so a cancel in between still releases.
    const completed = yield* Effect.raceFirst(awaitCompletion, stopped(client)).pipe(
      Effect.tap((login) => (mayHaveSaved(login) ? context.credentialsChanged : Effect.void)),
    );
    pending = false;
    if (!completed.success) return yield* loginFailure(completed.error, completed.error);
    yield* confirm(client, context);
  });

  const signInWithApiKey = Effect.fnUntraced(function* (
    client: CodexClient.CodexAppServerClient["Service"],
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const submitted = yield* Deferred.make<string>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: "apiKey",
        fields: [{ name: "apiKey", label: "OpenAI API key", secret: true }],
      },
      (response) => {
        if (response.type !== "credentials") return Effect.void;
        const apiKey = response.values.apiKey?.trim();
        return apiKey
          ? Deferred.succeed(submitted, apiKey).pipe(Effect.asVoid)
          : Effect.fail(failure("respond", "Enter an OpenAI API key."));
      },
    );
    const apiKey = yield* Effect.raceFirst(Deferred.await(submitted), stopped(client));
    // The key is in the request payload, so no Codex error or cause is kept on this failure.
    yield* client.request("account/login/start", { type: "apiKey", apiKey }).pipe(
      // Codex may have saved the key unless it refuses it, even if the request is cancelled.
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && isRequestError(Cause.squash(exit.cause))
          ? Effect.void
          : context.credentialsChanged,
      ),
      Effect.mapError(() => failure("start", "Codex did not accept the API key.")),
    );
    yield* confirm(client, context);
  });

  const authenticate = Effect.fn("CodexCliAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const client = yield* openClient("start");
    if (methodId === "apiKey") return yield* signInWithApiKey(client, context);
    return yield* signInWithChatGpt(client, methodId, context);
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const client = yield* openClient("logout");
      yield* client
        .request("account/logout", undefined)
        .pipe(
          Effect.mapError((cause) =>
            failure("logout", "Codex could not sign out. Try again.", cause),
          ),
        );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(failure("logout", "Codex did not finish signing out in time.")),
    }),
    Effect.andThen(options.onChanged),
    Effect.as("Signed out of Codex."),
  );

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed(METHODS),
    defaultMethodId: "chatgpt",
    authenticate,
    logout,
  });
});
