import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderAuthCancelInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import { CodexSettings } from "@t3tools/contracts/settings";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeCodexCliAuth } from "./CodexCliAuth.ts";
import { resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import { materializeCodexShadowHome, resolveCodexCliLaunch } from "./Drivers/CodexHomeLayout.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

const RETRY_TEXT =
  "I signed in to Codex CLI, so you can hear audio now. Listen to the clip again and answer my last message.";

export class CodexCliSwitch extends Context.Service<
  CodexCliSwitch,
  {
    readonly start: (
      input: ProviderAuthStartInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderAuthCancelInput,
      ownerSessionId: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly subscribe: (
      input: { readonly instanceId: ProviderInstanceId },
      ownerSessionId: string,
    ) => Stream.Stream<ProviderAuthState, ProviderSetupError>;
  }
>()("t3/provider/CodexCliSwitch") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installation = yield* VendorCliInstallation.VendorCliInstallation;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const controllers = new Map<ProviderInstanceId, ProviderAuthController>();
  const retryThreads = new Map<ProviderInstanceId, ThreadId>();

  const failure = (instanceId: ProviderInstanceId, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "switch",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const readInstance = Effect.fn("CodexCliSwitch.readInstance")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => failure(instanceId, "Could not read provider settings.", cause)),
    );
    const entry = deriveProviderInstanceConfigMap(current)[instanceId];
    if (entry?.driver !== "codex")
      return yield* failure(instanceId, "This provider does not use Codex.");
    const config = yield* decodeCodexSettings(entry.config ?? {}).pipe(
      Effect.mapError((cause) =>
        failure(instanceId, "The provider instance configuration is invalid.", cause),
      ),
    );
    return { entry, config };
  });

  const prepareCli = Effect.fn("CodexCliSwitch.prepareCli")(
    function* (instanceId: ProviderInstanceId) {
      const { entry, config } = yield* readInstance(instanceId);
      const launch = yield* resolveCodexCliLaunch(config, entry.environment);
      if (["", "codex"].includes(config.binaryPath.trim())) {
        const started = yield* installation
          .start({ driver: "codex", env: launch.environment })
          .pipe(Effect.mapError((error) => failure(instanceId, error.detail, error)));
        const finished = yield* installation.changes("codex").pipe(
          Stream.filter(
            (state) =>
              state.operationId !== started.operationId ||
              state.phase === "succeeded" ||
              state.phase === "failed" ||
              state.phase === "cancelled",
          ),
          Stream.runHead,
          Effect.map(Option.getOrElse(() => started)),
        );
        if (finished.phase !== "succeeded")
          return yield* failure(instanceId, finished.message ?? "Could not install Codex CLI.");
      }
      yield* materializeCodexShadowHome(launch.homeLayout).pipe(
        Effect.mapError((cause) => failure(instanceId, cause.message, cause)),
      );
      return {
        binaryPath: launch.binaryPath,
        homePath: launch.homePath,
        launchArgs: resolveCodexLaunchArgs(launch.launchArgs, launch.environment),
        environment: launch.environment,
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  const askAgain = Effect.fn("CodexCliSwitch.askAgain")(function* (threadId: ThreadId) {
    const id = yield* random.uuidV4();
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`codex-cli-switch:${id}`),
      messageId: MessageId.make(`codex-cli-switch:${id}`),
      threadId,
      text: RETRY_TEXT,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  const switchInstance = Effect.fn("CodexCliSwitch.switchInstance")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const { entry } = yield* readInstance(instanceId);
    const changes = yield* instances.subscribeChanges;
    const previous = yield* instances.getInstance(instanceId);
    yield* settings
      .updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          ...entry,
          config: {
            ...(entry.config as Record<string, unknown> | undefined),
            setupMode: "existing",
          },
        },
      })
      .pipe(
        Effect.mapError((cause) =>
          failure(instanceId, "Signed in, but could not switch to Codex CLI. Try again.", cause),
        ),
      );
    // A message sent before the registry swaps the instance would still use the old connection.
    const replaced = instances
      .getInstance(instanceId)
      .pipe(Effect.map((current) => current !== undefined && current !== previous));
    yield* Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(changes)).pipe(
      Stream.mapEffect(() => replaced),
      Stream.filter(Boolean),
      Stream.runHead,
      Effect.timeoutOption("30 seconds"),
    );
    const threadId = retryThreads.get(instanceId);
    if (threadId === undefined) return;
    yield* askAgain(threadId).pipe(Effect.ignoreCause({ log: true }));
  }, Effect.scoped);

  const controllerFor = Effect.fn("CodexCliSwitch.controllerFor")(function* (
    instanceId: ProviderInstanceId,
  ) {
    return yield* lock.withPermit(
      Effect.gen(function* () {
        const existing = controllers.get(instanceId);
        if (existing !== undefined) return existing;
        const controller = yield* makeCodexCliAuth({
          instanceId,
          credentialKey: `codex-cli-switch:${instanceId}`,
          launch: prepareCli(instanceId),
          keepChatGptLogin: true,
          onChanged: switchInstance(instanceId),
          timeoutMs: 20 * 60_000,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(Scope.Scope, scope),
        );
        controllers.set(instanceId, controller);
        return controller;
      }),
    );
  });

  return CodexCliSwitch.of({
    start: Effect.fn("CodexCliSwitch.start")(function* (input, ownerSessionId) {
      const { config } = yield* readInstance(input.instanceId);
      if (config.setupMode !== "managed")
        return yield* failure(input.instanceId, "This provider already uses Codex CLI.");
      const controller = yield* controllerFor(input.instanceId);
      if (!controller.isChangingCredentials || !(yield* controller.isChangingCredentials)) {
        if (input.retryThreadId === undefined) retryThreads.delete(input.instanceId);
        else retryThreads.set(input.instanceId, input.retryThreadId);
      }
      return yield* controller.start(
        ownerSessionId,
        undefined,
        "chatgpt",
        undefined,
        input.callbackMode,
      );
    }),
    cancel: Effect.fn("CodexCliSwitch.cancel")(function* (input, ownerSessionId) {
      const controller = yield* controllerFor(input.instanceId);
      return yield* controller.cancel(ownerSessionId, input.flowId);
    }),
    subscribe: (input, ownerSessionId) =>
      Stream.unwrap(
        controllerFor(input.instanceId).pipe(
          Effect.map((controller) => controller.subscribe(ownerSessionId)),
        ),
      ),
  });
});

export const layer = Layer.effect(CodexCliSwitch, make);
