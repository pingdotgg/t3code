import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";

import { withCodexAppServerClient } from "./CodexProvider.ts";

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  { id: "chatgpt", name: "ChatGPT account", description: null, type: "agent" },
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

type LoginCompleted = CodexSchema.V2AccountLoginCompletedNotification;

export interface CodexCliAuthLaunch {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}

/**
 * Sign-in for a Codex instance that uses the user's own Codex CLI login. Each flow starts its own
 * short-lived `codex app-server` and drives `account/login/*`, so the CLI keeps owning auth.json.
 */
export const makeCodexCliAuth = Effect.fn("makeCodexCliAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** Instances that share this key share one Codex home, so one sign-in affects all of them. */
  readonly credentialKey: string;
  readonly launch: Effect.Effect<CodexCliAuthLaunch, ProviderSetupError>;
  /** Runs after Codex confirms a sign-in or sign-out, to refresh the provider snapshot. */
  readonly onChanged: Effect.Effect<void, ProviderSetupError>;
  readonly keepChatGptLogin?: boolean;
  readonly timeoutMs?: number;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const openClient = Effect.fnUntraced(function* (operation: string) {
    const launch = yield* options.launch;
    const { client } = yield* withCodexAppServerClient({ ...launch, cwd: process.cwd() }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((cause) =>
        isSpawnError(cause)
          ? failure(operation, "Codex is not installed. Install Codex, then sign in.", cause)
          : failure(operation, "Could not start Codex. Try again.", cause),
      ),
    );
    return client;
  });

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
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    // Register before starting: Codex may report completion before the start response is read.
    const completions = yield* Queue.unbounded<LoginCompleted>();
    yield* client.handleServerNotification("account/login/completed", (notification) =>
      Queue.offer(completions, notification).pipe(Effect.asVoid),
    );
    // Only a client on this machine (server mode) can reach the CLI's localhost callback.
    const started = yield* client
      .request(
        "account/login/start",
        context.callbackMode === "server" ? { type: "chatgpt" } : { type: "chatgptDeviceCode" },
      )
      .pipe(
        Effect.mapError((cause) =>
          loginFailure(isRequestError(cause) ? cause.errorMessage : null, cause),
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
      // The callback is a localhost port on this machine, which the client shares in server mode.
      yield* context.setInteraction({
        type: "browser",
        id: "browser",
        url,
        requiresConsent: false,
        acceptsCallback: false,
      });
    } else {
      const userCode = started.userCode.trim();
      if (!userCode || userCode.length > 256)
        return yield* failure("start", "Codex returned an invalid device code.");
      yield* context.setInteraction({ type: "deviceCode", id: "deviceCode", url, userCode });
    }

    const awaitCompletion = Effect.gen(function* () {
      while (true) {
        const notification = yield* Queue.take(completions);
        if (notification.loginId === loginId) return notification;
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
    if (options.keepChatGptLogin) {
      const current = yield* client
        .request("account/read", { refreshToken: true })
        .pipe(Effect.option);
      if (Option.isSome(current) && current.value.account?.type === "chatgpt")
        return yield* confirm(client, context);
    }
    return yield* signInWithChatGpt(client, context);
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
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
});
