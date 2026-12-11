// @effect-diagnostics globalFetch:off globalFetchInEffect:off - Delivers a pasted redirect to the Codex CLI's own loopback listener; no proxy or HttpClient layer applies.
import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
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
  "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings, or use an API key.";

/** The CLI's own loopback redirect, when its browser sign-in uses one. */
function loopbackRedirect(authUrl: string) {
  try {
    const url = new URL(authUrl);
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    if (!redirectUri || !state) return null;
    const redirect = new URL(redirectUri);
    return redirect.protocol === "http:" &&
      (redirect.hostname === "127.0.0.1" || redirect.hostname === "localhost")
      ? { redirectUri, state }
      : null;
  } catch {
    return null;
  }
}

/**
 * Delivers a pasted redirect to the CLI's callback listener. Codex answers with a redirect to its
 * own /success page, which finishes the login, so follow redirects that stay on that listener.
 */
const forwardLoopbackCallback = Effect.fn("CodexCliAuth.forwardLoopbackCallback")(
  function* (callback: URL, failed: () => ProviderSetupError) {
    let current = callback;
    for (let hop = 0; hop < 4; hop++) {
      const target = current;
      const response = yield* Effect.tryPromise({
        try: (signal) => fetch(target, { redirect: "manual", signal }),
        catch: failed,
      });
      yield* Effect.promise(() => response.arrayBuffer().catch(() => undefined));
      if (response.ok) return;
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;
      if (!URL.canParse(location, target.href)) break;
      current = new URL(location, target);
      if (current.protocol !== "http:" || current.port !== callback.port) break;
      if (current.hostname !== "127.0.0.1" && current.hostname !== "localhost") break;
    }
    return yield* failed();
  },
  (effect, _callback, failed) =>
    effect.pipe(
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail(failed()) }),
    ),
);

type LoginCompleted = CodexSchema.V2AccountLoginCompletedNotification;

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
    let pending = true;
    yield* Effect.addFinalizer(() =>
      pending
        ? client
            .request("account/login/cancel", { loginId })
            .pipe(Effect.timeout("5 seconds"), Effect.ignore)
        : Effect.void,
    );

    const url = started.type === "chatgpt" ? started.authUrl : started.verificationUrl;
    if (!SIGN_IN_URL.test(url))
      return yield* failure("start", "Codex returned an invalid sign-in link.");
    if (started.type === "chatgpt") {
      const loopback = loopbackRedirect(url);
      yield* context.setInteraction(
        {
          type: "browser",
          id: "browser",
          url,
          requiresConsent: false,
          acceptsCallback: loopback !== null,
        },
        undefined,
        loopback === null
          ? undefined
          : (callbackUrl) =>
              Effect.gen(function* () {
                const validated = yield* Effect.try({
                  try: () => oauthCallbackUrl(callbackUrl, loopback.redirectUri, loopback.state),
                  catch: () =>
                    failure(
                      "complete",
                      "This redirect URL does not belong to the active Codex sign-in.",
                    ),
                });
                yield* forwardLoopbackCallback(validated, () =>
                  failure("complete", "Could not deliver the sign-in to Codex. Start again."),
                );
              }),
      );
    } else {
      const userCode = started.userCode.trim();
      if (!userCode || userCode.length > 256)
        return yield* failure("start", "Codex returned an invalid device code.");
      yield* context.setInteraction({ type: "deviceCode", id: "deviceCode", url, userCode });
    }

    const awaitCompletion = Effect.gen(function* () {
      while (true) {
        const notification = yield* Queue.take(completions);
        if (notification.loginId == null || notification.loginId === loginId) return notification;
      }
    });
    const completed = yield* Effect.raceFirst(awaitCompletion, stopped(client));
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
    yield* client
      .request("account/login/start", { type: "apiKey", apiKey })
      .pipe(Effect.mapError(() => failure("start", "Codex did not accept the API key.")));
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
