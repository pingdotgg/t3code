// @effect-diagnostics nodeBuiltinImport:off - node:http forwards the loopback callback and validated same-loopback redirects to the local codex app-server without proxy handling.
import * as NodeHttp from "node:http";

import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import {
  oauthCallbackUrl,
  parseLoopbackOAuthAuthorizationUrl,
} from "@t3tools/shared/oauthCallback";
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
  {
    id: "chatgpt-device-code",
    name: "Device code",
    description: "Sign in with a one-time code in any browser.",
    type: "agent",
  },
  {
    id: "chatgpt-browser",
    name: "Browser sign-in",
    description: "Sign in with ChatGPT using a local browser redirect.",
    type: "agent",
  },
  { id: "apiKey", name: "API key", description: null, type: "credentials" },
];

const isSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const isRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);
// Codex's text when the OpenAI auth server refuses device-code sign-in for this account or server.
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
  "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings (https://chatgpt.com/#settings/Security), or pick Browser sign-in or API key and sign in again.";

function normalizeSignInUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384 || !URL.canParse(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  return parsed.protocol === "https:" || parsed.protocol === "http:"
    ? parsed.toString()
    : undefined;
}

function loopbackRedirectTarget(authUrl: string): {
  readonly redirectUri: string;
  readonly state: string;
} | null {
  try {
    const parsed = parseLoopbackOAuthAuthorizationUrl(authUrl);
    return { redirectUri: parsed.redirectUri, state: parsed.state };
  } catch {
    return null;
  }
}

const MAX_LOOPBACK_REDIRECTS = 3;

function sameLoopbackRedirect(initial: URL, current: URL, location: string): URL | null {
  const trimmed = location.trim();
  if (!trimmed || trimmed.length > 16_384 || /[\r\n]/.test(trimmed)) return null;
  try {
    const next = new URL(trimmed, current);
    if (
      next.protocol !== "http:" ||
      (next.hostname !== "127.0.0.1" && next.hostname !== "localhost") ||
      next.port !== initial.port ||
      next.username ||
      next.password
    ) {
      return null;
    }
    return next;
  } catch {
    return null;
  }
}

interface LoopbackResponse {
  readonly status: number;
  readonly location: string | undefined;
}

function requestLoopbackOnce(
  instanceId: ProviderInstanceId,
  target: URL,
): Effect.Effect<LoopbackResponse, ProviderSetupError> {
  return Effect.callback<LoopbackResponse, ProviderSetupError>((resume) => {
    const failed = () =>
      new ProviderSetupError({
        instanceId,
        operation: "complete",
        detail: "Could not deliver the sign-in response to Codex. Start sign-in again.",
      });
    let settled = false;
    const finish = (result: Effect.Effect<LoopbackResponse, ProviderSetupError>) => {
      if (settled) return;
      settled = true;
      resume(result);
    };
    let response: NodeHttp.IncomingMessage | undefined;
    const request = NodeHttp.request(
      {
        protocol: "http:",
        hostname: "127.0.0.1",
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: { host: target.host },
        agent: false,
      },
      (incoming) => {
        response = incoming;
        incoming.once("error", () => finish(Effect.fail(failed())));
        incoming.once("end", () => {
          finish(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              location:
                typeof incoming.headers.location === "string"
                  ? incoming.headers.location
                  : undefined,
            }),
          );
        });
        incoming.once("close", () => {
          if (!incoming.complete) finish(Effect.fail(failed()));
        });
        incoming.resume();
      },
    );
    request.once("error", () => finish(Effect.fail(failed())));
    request.end();
    return Effect.sync(() => {
      request.destroy();
      response?.destroy();
    });
  });
}

function forwardLoopbackCallback(
  instanceId: ProviderInstanceId,
  callback: URL,
): Effect.Effect<void, ProviderSetupError> {
  const failed = () =>
    new ProviderSetupError({
      instanceId,
      operation: "complete",
      detail: "Could not deliver the sign-in response to Codex. Start sign-in again.",
    });
  return Effect.gen(function* () {
    let current = callback;
    for (let hop = 0; hop <= MAX_LOOPBACK_REDIRECTS; hop += 1) {
      const { status, location } = yield* requestLoopbackOnce(instanceId, current);
      if (status >= 200 && status < 300) return;
      if (
        (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
        location !== undefined &&
        hop < MAX_LOOPBACK_REDIRECTS
      ) {
        const next = sameLoopbackRedirect(callback, current, location);
        if (next !== null) {
          current = next;
          continue;
        }
      }
      return yield* failed();
    }
    return yield* failed();
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.fail(
          new ProviderSetupError({
            instanceId,
            operation: "complete",
            detail: "The Codex sign-in response timed out. Start sign-in again.",
          }),
        ),
    }),
  );
}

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
    // Only a client on this machine (server mode) can reach the CLI's localhost callback by default;
    // explicit browser or device-code methods let remote or restricted accounts override that choice.
    const loginType =
      methodId === "chatgpt-device-code"
        ? ("chatgptDeviceCode" as const)
        : methodId === "chatgpt-browser"
          ? ("chatgpt" as const)
          : context.callbackMode === "server"
            ? ("chatgpt" as const)
            : ("chatgptDeviceCode" as const);
    const startLogin = Effect.fn("CodexCliAuth.startLogin")((type: typeof loginType) =>
      client
        .request("account/login/start", { type })
        .pipe(
          Effect.mapError((cause) =>
            loginFailure(isRequestError(cause) ? cause.errorMessage : null, cause),
          ),
        ),
    );
    // ChatGPT refuses device codes until the account turns them on. When the person did not pick
    // device code, continue with browser sign-in, whose redirect they paste back from any device.
    const started = yield* startLogin(loginType).pipe(
      Effect.catchIf(
        (error) =>
          methodId === "chatgpt" &&
          loginType === "chatgptDeviceCode" &&
          error.detail === DEVICE_CODE_DISABLED_DETAIL,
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
    yield* context.markCredentialsChanged;

    const url = normalizeSignInUrl(
      started.type === "chatgpt" ? started.authUrl : started.verificationUrl,
    );
    if (!url) return yield* failure("start", "Codex returned an invalid sign-in link.");
    if (started.type === "chatgpt") {
      const loopback = loopbackRedirectTarget(url);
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
                yield* forwardLoopbackCallback(options.instanceId, validated);
                if (!validated.searchParams.has("error")) {
                  yield* context.verifying;
                }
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
    yield* context.markCredentialsChanged;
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
