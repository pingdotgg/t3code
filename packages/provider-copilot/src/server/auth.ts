import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  copilotCall,
  CopilotSdk,
  errorText,
  type CopilotClientHandle,
  type CopilotSignInRequest,
  type CopilotSignInStep,
} from "./sdk.ts";

const GITHUB: ProviderAuthMethod = {
  id: "github",
  name: "GitHub.com",
  description: null,
  type: "agent",
};
const ENTERPRISE: ProviderAuthMethod = {
  id: "enterprise",
  name: "GitHub Enterprise Cloud (ghe.com)",
  description: null,
  type: "credentials",
};

const SIGN_IN_URL = /^https:\/\//iu;
const ENTERPRISE_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com$/u;

/** Copilot signs in only on github.com and `<company>.ghe.com`, not on a self-hosted server. */
function enterpriseHost(value: string | undefined): string | undefined {
  const host = value
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, "")
    .replace(/\/.*$/u, "");
  return host !== undefined && ENTERPRISE_HOST.test(host) ? host : undefined;
}

type FailedStep = Extract<CopilotSignInStep, { readonly kind: "failed" }>;

// Most failures arrive as `other`, so only Copilot's text tells them apart. It is never shown.
function failedStepDetail({ reason, message }: FailedStep): string {
  if (reason === "storage-declined") {
    return "GitHub Copilot did not save this sign-in, so nothing changed.";
  }
  if (reason === "tenant-denied") return "Your company does not allow this sign-in.";
  if (/access_denied/iu.test(message)) return "The sign-in was declined on GitHub. Start again.";
  if (/expired/iu.test(message)) return "The sign-in expired. Start again.";
  if (
    reason === "github-verification-unavailable" ||
    /error sending request|request failed/iu.test(message)
  ) {
    return "GitHub Copilot could not reach GitHub. Check the connection, then start again.";
  }
  return "GitHub Copilot could not finish sign-in. Start again.";
}

/**
 * Sign-in for the login Copilot keeps itself. Each flow runs its own short-lived CLI, which saves
 * the login, so T3 Code never sees a GitHub token.
 */
export const makeCopilotAuth = Effect.fn("makeCopilotAuth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  /** The instance brings its own GitHub token, so there is no saved login to change. */
  readonly usesOwnToken: boolean;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** Refreshes the provider status, which reads the login in a new CLI process. */
  readonly onChanged: Effect.Effect<void>;
}) {
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sdk = yield* CopilotSdk;
  const environmentHost = enterpriseHost(
    options.environment.COPILOT_GH_HOST ?? options.environment.GH_HOST,
  );

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const openClient = Effect.fnUntraced(
    function* (operation: string) {
      yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);
      return yield* sdk
        .open({
          binaryPath: options.binaryPath,
          environment: options.environment,
          cwd: options.cwd,
        })
        .pipe(Effect.mapError((cause) => failure(operation, cause.message, cause)));
    },
    Effect.provideService(AgentScope, agentScope),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );

  const askEnterpriseHost = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const submitted = yield* Deferred.make<string>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: "enterpriseHost",
        fields: [{ name: "host", label: "ghe.com address", secret: false }],
      },
      (response) => {
        if (response.type !== "credentials") return Effect.void;
        const host = enterpriseHost(response.values.host);
        return host === undefined
          ? Effect.fail(
              failure("respond", "Enter an address that ends in .ghe.com, such as acme.ghe.com."),
            )
          : Deferred.succeed(submitted, host).pipe(Effect.asVoid);
      },
    );
    return yield* Deferred.await(submitted);
  });

  const askPlaintextStorage = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const answered = yield* Deferred.make<boolean>();
    yield* context.setInteraction(
      { type: "plaintextStorage", id: "plaintextStorage" },
      (response) =>
        response.type === "plaintextStorage"
          ? Deferred.succeed(answered, response.allow).pipe(Effect.asVoid)
          : Effect.void,
    );
    return yield* Deferred.await(answered);
  });

  /** Runs one GitHub sign-in to its end and returns the account Copilot saved. */
  const signIn = Effect.fnUntraced(function* (
    client: CopilotClientHandle,
    request: CopilotSignInRequest,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const couldNotFinish = Effect.mapError((cause: unknown) =>
      failure("start", "GitHub Copilot could not finish sign-in. Start again.", cause),
    );
    const flowId = yield* copilotCall("account.authenticate.begin", () =>
      client.beginSignIn(request),
    ).pipe(couldNotFinish);
    let pending = true;
    yield* Effect.addFinalizer(() =>
      pending
        ? copilotCall("account.authenticate.cancel", () => client.cancelSignIn(flowId)).pipe(
            Effect.timeout("5 seconds"),
            Effect.ignore,
          )
        : Effect.void,
    );
    const advance = (allowPlaintext?: boolean) =>
      copilotCall("account.authenticate.advance", () =>
        client.advanceSignIn(flowId, allowPlaintext),
      ).pipe(couldNotFinish);

    let step = yield* advance();
    while (true) {
      switch (step.kind) {
        case "open-url":
        case "device-code": {
          const url = step.kind === "open-url" ? step.url : step.verificationUri;
          if (!SIGN_IN_URL.test(url)) {
            return yield* failure("start", "GitHub Copilot returned an invalid sign-in link.");
          }
          yield* context.setInteraction(
            step.kind === "open-url"
              ? {
                  type: "browser",
                  id: "browser",
                  url,
                  requiresConsent: false,
                  acceptsCallback: false,
                }
              : { type: "deviceCode", id: "deviceCode", url, userCode: step.userCode },
          );
          step = yield* advance();
          break;
        }
        case "plaintext-consent-required":
          step = yield* advance(yield* askPlaintextStorage(context));
          break;
        case "completed":
          pending = false;
          return step.account.accountId;
        case "failed":
          pending = false;
          yield* Effect.logWarning("GitHub Copilot sign-in failed.", { reason: step.reason });
          return yield* failure("start", failedStepDetail(step));
      }
    }
  });

  const authenticate = Effect.fn("CopilotAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const host =
      methodId === ENTERPRISE.id
        ? (environmentHost ?? (yield* askEnterpriseHost(context)))
        : undefined;
    const client = yield* openClient("start");
    const before = yield* copilotCall("auth.status", () => client.auth()).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    // Only a client on this machine (server mode) can reach the CLI's localhost callback.
    const method = context.callbackMode === "server" ? "web" : "device-code";
    const accountId = yield* signIn(
      client,
      host === undefined
        ? { kind: "gitHub", method }
        : { kind: "gitHubEnterpriseCloud", host, method },
      context,
    );
    yield* context.verifying;
    // Copilot keeps using the account it had, so a change of account has to be selected. A failed
    // read may hide one.
    if (before === undefined || before.authType === "user") {
      yield* copilotCall("account.setActive", () => client.useAccount(accountId)).pipe(
        Effect.mapError((cause) =>
          failure(
            "verify",
            "Signed in, but GitHub Copilot is still on the previous account. Try again.",
            cause,
          ),
        ),
      );
    }
    yield* options.onChanged;
  });

  const logout = Effect.scoped(
    Effect.gen(function* () {
      const client = yield* openClient("logout");
      yield* copilotCall("account.logoutCurrent", () => client.signOut()).pipe(
        Effect.mapError((cause) =>
          failure(
            "logout",
            // Copilot asks the keychain to forget even a login it had to save in its own file.
            /keychain|keyring/iu.test(errorText(cause.cause))
              ? `GitHub Copilot cannot remove its saved login on a computer without a system keychain. Remove it from config.json in Copilot's folder (${options.environment.COPILOT_HOME || "~/.copilot"}).`
              : "GitHub Copilot could not sign out. Try again.",
            cause,
          ),
        ),
      );
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(failure("logout", "GitHub Copilot did not finish signing out in time.")),
    }),
    Effect.andThen(options.onChanged),
    Effect.as("Signed out of GitHub Copilot."),
  );

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      // The keychain holds one login per account for this user, whatever `COPILOT_HOME` says.
      key: options.usesOwnToken ? `copilot-token:${options.instanceId}` : "copilot-login",
    },
    methods: Effect.succeed(
      options.usesOwnToken
        ? []
        : environmentHost === undefined
          ? [GITHUB, ENTERPRISE]
          : [ENTERPRISE, GITHUB],
    ),
    authenticate,
    logout,
  });
});
