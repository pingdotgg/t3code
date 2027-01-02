import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type {
  ApiGatewayTestResult,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import type {
  ProviderDriverCreateInput,
  ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Stream from "effect/Stream";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import { TEXT_GENERATOR_DRIVERS } from "../../textGeneration/textGeneratorDrivers.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import { makePendingCodexProvider } from "../CodexProvider.ts";
import { ProviderDriverError } from "../Errors.ts";
import { codexGatewayHome } from "./CodexHomeLayout.ts";

const driver = ProviderDriverKind.make("codex");
const decodeSettings = Schema.decodeSync(CodexSettings);
const keyName = "T3_CODEX_GATEWAY_API_KEY";

function gatewayLaunch(baseUrl: string, apiKey: string, host: NodeJS.ProcessEnv) {
  const environment = Object.fromEntries(
    Object.entries(host).filter(
      ([name]) =>
        !/^(?:ACCESS_TOKEN|OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|CODEX_HOME|CODEX_SQLITE_HOME|T3CODE_CODEX_LAUNCH_ARGS|T3_CODEX_GATEWAY_API_KEY)$/i.test(
          name,
        ),
    ),
  );
  const launchArgs = [
    'model_provider="t3_gateway"',
    `model_providers.t3_gateway={name="T3 Gateway",base_url=${JSON.stringify(baseUrl)},wire_api="responses",env_key="${keyName}",requires_openai_auth=false,supports_websockets=false}`,
    `shell_environment_policy.exclude=["${keyName}"]`,
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
  return { launchArgs, environment: { ...environment, [keyName]: apiKey } };
}

const failureType = Schema.Literals([
  "error",
  "response.failed",
  "response.incomplete",
  "response.cancelled",
]);
const isFailureType = Schema.is(failureType);
const terminalResponse = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: failureType }),
      Schema.Struct({
        type: Schema.Literal("response.completed"),
        response: Schema.Struct({ status: Schema.Literal("completed") }),
      }),
    ]),
  ),
);
const failedTest: ApiGatewayTestResult = { status: "failed" };
const maxTestEventSize = 10 * 1024 * 1024;

function rejectedGateway(provider: ServerProvider): ServerProvider {
  return {
    ...provider,
    gatewayStatus: "rejected",
    status: "error",
    auth: { ...provider.auth, status: "unauthenticated" },
    message: "The gateway rejected the API key.",
  };
}

export const makeCodexGateway = Effect.fn("CodexGateway.make")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const { instanceId, enabled, config, displayName, accentColor } = input;
  const http = yield* HttpClient.HttpClient;
  const host = yield* ProviderHost.ProviderHost;
  const installation = yield* CodexInstallation.CodexInstallation;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = codexGatewayHome(path, (yield* ServerConfig.ServerConfig).stateDir, instanceId);
  const instanceEnvironment = yield* mergeProviderInstanceEnvironment(
    input.environment,
    yield* HostProcess.Environment,
  );
  const apiKey = typeof config.gatewayKey === "string" ? config.gatewayKey.trim() : "";
  const baseUrl = config.gatewayUrl
    ? new URL(config.gatewayUrl).href.replace(/[?#]*$/, "").replace(/\/+$/, "")
    : "";
  const continuationIdentity = { driverKind: driver, continuationKey: `codex:home:${homePath}` };
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind: driver,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const settings = decodeSettings({
    setupMode: "gateway",
    homePath,
    enabled,
    customModels: config.customModels,
  });
  const pending = makePendingCodexProvider(settings).pipe(
    Effect.map((draft): ServerProvider => ({
      ...stamp(draft),
      gatewayStatus: "pending",
      slashCommands: draft.slashCommands.filter(({ name }) => name !== "feedback"),
    })),
  );
  let lastModels: ReadonlyArray<ServerProviderModel> = [];
  let rejected: ServerProvider | undefined;
  let publishRejection: Effect.Effect<void> | undefined;
  const check = Effect.gen(function* (): Effect.fn.Return<ServerProvider> {
    const rejectionAtStart = rejected;
    const base = yield* pending;
    if (!enabled) return base;
    if (!baseUrl || !apiKey)
      return {
        ...base,
        gatewayStatus: "missing",
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Enter the gateway URL and API key.",
      };
    const [executable, result] = yield* Effect.all(
      [
        installation.resolve().pipe(Effect.orElseSucceed(() => null)),
        TEXT_GENERATOR_DRIVERS.openaiCompatible
          .listModels({ baseUrl, apiKey, label: "Gateway" })
          .pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.result),
      ],
      { concurrency: 2 },
    );
    // A model test can reject the key while a successful listing is still waiting on Codex.
    if (rejected && rejected !== rejectionAtStart) return rejected;
    const status = Result.isFailure(result) ? result.failure.status : undefined;
    if (Result.isSuccess(result)) {
      rejected = undefined;
      const byId = new Map<string, ServerProviderModel>();
      for (const { id, name } of result.success) {
        // Some gateways repeat the same ID for different backends. Prefer a display name.
        if (byId.has(id) && name === id) continue;
        byId.set(id, { slug: id, name, isCustom: false, capabilities: null });
      }
      lastModels = [...byId.values()];
    }
    const models = providerModelsFromSettings(lastModels, config.customModels, null);
    const gatewayStatus = Result.isSuccess(result)
      ? lastModels.length
        ? "listed"
        : "empty"
      : "failed";
    const message = !executable
      ? "Install Codex to use this gateway."
      : gatewayStatus === "failed"
        ? `Could not list models${status ? ` (HTTP ${status})` : ""}. Check the connection or add model IDs manually.`
        : models.length === 0
          ? "No models listed. Add model IDs manually."
          : undefined;
    const checked: ServerProvider = {
      ...base,
      models,
      gatewayStatus,
      message,
      installed: executable !== null,
      version: executable?.version ?? null,
      status: !executable || !models.length ? "error" : message ? "warning" : "ready",
      auth: {
        status: Result.isSuccess(result) ? "authenticated" : "unknown",
        type: "apiKey",
        endpoint: new URL(baseUrl).origin,
      },
    };
    if (rejected || status === 401 || status === 403) rejected = rejectedGateway(checked);
    return rejected ?? checked;
  });
  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance: () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
      ),
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: () => false,
    initialSnapshot: () => pending,
    checkProvider: check,
    enrichSnapshot: ({ snapshot: current, publishSnapshot }) => {
      // This publisher belongs to the latest check, even if a model test began on an older one.
      publishRejection = Effect.uninterruptible(
        Effect.gen(function* () {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          rejected = rejectedGateway({ ...current, checkedAt });
          yield* publishSnapshot(rejected);
        }),
      );
      return rejected && current.gatewayStatus !== "rejected" ? publishRejection : Effect.void;
    },
    refreshOnInterval: false,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver,
          instanceId,
          detail: "Could not prepare the gateway.",
          cause,
        }),
    ),
  );

  const testGatewayModel = Effect.fn("CodexGateway.testModel")(function* (
    model: string,
  ): Effect.fn.Return<ApiGatewayTestResult> {
    const current = yield* snapshot.getSnapshot;
    if (
      !enabled ||
      !apiKey ||
      !baseUrl ||
      !publishRejection ||
      rejected ||
      current.status === "error" ||
      !current.models.some(({ slug }) => slug === model)
    ) {
      return { status: "unavailable" };
    }
    const request = HttpClientRequest.post(`${baseUrl}/responses`).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJsonUnsafe({
        model,
        instructions: "Reply only with OK.",
        input: [{ role: "user", content: [{ type: "input_text", text: "Test" }] }],
        stream: true,
        store: false,
        max_output_tokens: 64,
      }),
    );
    return yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.flatMap((response) => {
          if (response.status < 200 || response.status >= 300) {
            const failure: ApiGatewayTestResult = {
              status: "failed",
              httpStatus: response.status,
            };
            // A 403 on /responses can be specific to the selected model.
            return response.status === 401 && publishRejection
              ? Effect.as(publishRejection, failure)
              : Effect.succeed(failure);
          }
          // This is a one-shot POST. Ignore reconnect hints and stop at the first terminal event.
          let outcome: ApiGatewayTestResult | undefined;
          const parser = Sse.makeParser(
            (frame) => {
              if (frame._tag === "Retry" || outcome) return;
              // The parser only limits pending data. A chunk can also finish an oversized event.
              if (frame.data.length > maxTestEventSize || isFailureType(frame.event)) {
                outcome = failedTest;
                return;
              }
              const event = terminalResponse(frame.data);
              if (Result.isSuccess(event)) {
                outcome =
                  event.success.type === "response.completed" ? { status: "ok" } : failedTest;
              }
            },
            { dispatchEmptyNamedEvents: true, maxEventSize: maxTestEventSize },
          );
          return response.stream.pipe(
            Stream.decodeText(),
            Stream.runForEachWhile((chunk) =>
              Effect.sync(() => !parser.feed(chunk) && outcome === undefined),
            ),
            Effect.map(() => outcome ?? failedTest),
          );
        }),
        Effect.scoped,
        Effect.timeout("30 seconds"),
        Effect.orElseSucceed(() => failedTest),
      );
  });
  const checkModelAccess = Effect.gen(function* () {
    if (rejected || (yield* snapshot.getSnapshot).gatewayStatus === "rejected")
      return yield* new ProviderSetupError({
        instanceId,
        operation: "runtime",
        detail: "The gateway rejected the API key.",
      });
  });
  const resolveRuntime = Effect.gen(function* () {
    yield* checkModelAccess;
    if (!apiKey || !baseUrl)
      return yield* new ProviderSetupError({
        instanceId,
        operation: "runtime",
        detail: "Enter the gateway URL and API key.",
      });
    const executable = yield* installation.acquire().pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation: "install",
            detail: "Install Codex to use this gateway.",
            cause,
          }),
      ),
    );
    yield* fs.makeDirectory(homePath, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation: "runtime",
            detail: "Could not prepare the gateway folder.",
            cause,
          }),
      ),
    );
    const { environment, launchArgs } = gatewayLaunch(baseUrl, apiKey, instanceEnvironment);
    return {
      config: { ...settings, binaryPath: executable.executablePath, launchArgs },
      environment: { ...environment, CODEX_HOME: homePath },
      revision: instanceId,
    };
  });
  const orchestrationAdapter = yield* makeLazyProviderAdapter({
    instanceId,
    driver,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: codexViewedIdlePolicy,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    hasNeedsOwnTurn: true,
    loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
    create: ({ createCodexAdapter }) =>
      createCodexAdapter(
        { ...input, config: settings, environment: [] },
        {
          models: snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
          resolveRuntime,
          checkModelAccess,
        },
      ),
  });
  const textGeneration = yield* makeCodexTextGeneration(
    settings,
    undefined,
    snapshot.getSnapshot,
    resolveRuntime,
  );
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    testGatewayModel,
    orchestrationAdapter,
    textGeneration,
    investigatesCheckout: true,
  } satisfies ProviderInstance;
});
