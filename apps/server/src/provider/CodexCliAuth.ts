import {
  ProviderSetupError,
  ProviderVoiceSettings,
  type ProviderVoiceSettingsInput,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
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
  { id: "apiKey", name: "API key", description: null, type: "credentials" },
];

const isSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const isRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const decodeVoiceSettings = Schema.decodeUnknownEffect(ProviderVoiceSettings);
const decodeRuntimeVoices = Schema.decodeUnknownEffect(
  Schema.Struct({
    voices: Schema.Struct({
      v1: Schema.Array(Schema.String),
      v3: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  }),
);
const SIGN_IN_URL = /^https?:\/\//i;
// Codex's text when the OpenAI auth server refuses device-code sign-in for this account or server.
const DEVICE_CODE_DISABLED =
  /device code login is not enabled|device code request failed with status 40[34]/i;
const DEVICE_CODE_DISABLED_DETAIL =
  "ChatGPT refused device code sign-in. Turn on device code sign-in for Codex in ChatGPT security settings, or use an API key.";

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

  const auth = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed(METHODS),
    defaultMethodId: "chatgpt",
    authenticate,
    logout,
  });
  const voiceSettings = Effect.fn("CodexCliAuth.voiceSettings")(
    function* (change: ProviderVoiceSettingsInput["change"]) {
      const client = yield* openClient("voice");
      const { account } = yield* client.request("account/read", { refreshToken: false });
      if (account?.type !== "chatgpt")
        return yield* failure("voice", "Sign in to Codex with ChatGPT to choose a voice.");
      const accountEmail = account.email;
      if (change && change.accountEmail !== accountEmail)
        return yield* failure("voice", "The signed-in account changed. Reopen the voice picker.");
      const read = client.raw.request("account/voiceSettings/read", {}).pipe(
        Effect.flatMap((result) =>
          decodeVoiceSettings({
            ...(typeof result === "object" && result !== null ? result : {}),
            accountEmail,
            source: "account",
          }),
        ),
      );
      const settings = yield* read.pipe(
        Effect.catchIf(
          (error) =>
            !change &&
            isRequestError(error) &&
            (error.code === -32601 ||
              (error.code === -32600 && error.errorMessage.includes("unknown variant"))),
          () =>
            Effect.gen(function* () {
              const { voices } = yield* decodeRuntimeVoices(
                yield* client.raw.request("thread/realtime/listVoices", {}),
              );
              const ids = voices.v3?.length ? voices.v3 : voices.v1;
              return yield* decodeVoiceSettings({
                source: "runtime",
                accountEmail,
                selected: "",
                voices: ids.map((voice) => ({
                  voice,
                  name: voice.charAt(0).toUpperCase() + voice.slice(1),
                })),
              });
            }),
        ),
      );
      if (!change || settings.selected === change.voice) return settings;
      if (
        settings.source !== "account" ||
        settings.selected !== change.previous ||
        !settings.voices.some((item) => item.voice === change.voice)
      )
        return yield* failure(
          "voice",
          "The available voices or selection changed. Reopen the voice picker.",
        );
      yield* client.raw.request("account/voiceSettings/write", { voice: change.voice });
      const saved = yield* read;
      if (saved.selected !== change.voice)
        return yield* failure(
          "voice",
          "ChatGPT did not confirm the new voice. Check the selection again.",
        );
      return saved;
    },
    Effect.timeout("20 seconds"),
    Effect.mapError((cause) =>
      isProviderSetupError(cause)
        ? cause
        : failure(
            "voice",
            "Could not verify your ChatGPT voice settings. Reopen the picker or sign in to Codex again.",
          ),
    ),
    (task) => auth.withAccess!(task),
    Effect.scoped,
  );
  return { ...auth, voiceSettings };
});
