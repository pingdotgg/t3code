import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthStartInput } from "@t3tools/contracts/providerSetup";
import { CodexSettings, resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeCodexCliAuth } from "./CodexCliAuth.ts";
import { resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import { materializeCodexShadowHome, resolveCodexCliLaunch } from "./Drivers/CodexHomeLayout.ts";
import type { ProviderAuthService } from "./ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);

export class CodexCliSwitch extends Context.Service<
  CodexCliSwitch,
  Pick<ProviderAuthService["Service"], "start" | "cancel" | "subscribe">
>()("t3/provider/CodexCliSwitch") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installation = yield* VendorCliInstallation.VendorCliInstallation;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();

  const retry = Effect.fn("CodexCliSwitch.retry")(function* (threadId: ThreadId) {
    const id = yield* random.uuidV4();
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId,
      text: "Listen to the clip again and answer my last request.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "server",
    });
  });

  const controllers = yield* RcMap.make({
    idleTimeToLive: "21 minutes",
    lookup: Effect.fn("CodexCliSwitch.controller")(function* (instanceId: ProviderInstanceId) {
      const failure = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "switch", detail, cause });

      const managedInstance = Effect.gen(function* () {
        const current = yield* settings.getSettings.pipe(
          Effect.mapError((cause) => failure("Could not read provider settings.", cause)),
        );
        const entry = current.providerInstances[instanceId];
        if (entry?.driver !== "codex" || !resolveProviderInstanceEnabled(entry))
          return yield* failure("This Codex connection is unavailable.");
        const config = yield* decodeCodexSettings(entry.config).pipe(
          Effect.mapError((cause) => failure("Invalid Codex settings.", cause)),
        );
        if (config.setupMode !== "managed")
          return yield* failure("This connection already uses Codex CLI.");
        return { entry, config };
      });

      const prepare = Effect.gen(function* () {
        const { entry, config } = yield* managedInstance;
        const launch = yield* resolveCodexCliLaunch(config, entry.environment);
        if (["", "codex"].includes(config.binaryPath.trim())) {
          const started = yield* installation
            .start({ driver: "codex", env: launch.environment })
            .pipe(Effect.mapError((error) => failure(error.detail, error)));
          const finished = yield* installation.changes("codex").pipe(
            Stream.filter(
              (state) =>
                state.operationId !== started.operationId ||
                VendorCliInstallation.isTerminal(state),
            ),
            Stream.runHead,
            Effect.map(Option.getOrElse(() => started)),
          );
          if (finished.operationId !== started.operationId || finished.phase !== "succeeded")
            return yield* failure(finished.message ?? "Could not install Codex CLI.");
        }
        yield* materializeCodexShadowHome(launch.homeLayout).pipe(
          Effect.mapError((cause) => failure(cause.message, cause)),
        );
        return {
          ...launch,
          launchArgs: resolveCodexLaunchArgs(launch.launchArgs, launch.environment),
        };
      }).pipe(Effect.provide(platform));

      let retryThreadId: ThreadId | undefined;
      const switchInstance = Effect.gen(function* () {
        const { entry } = yield* managedInstance;
        const changes = yield* instances.subscribeChanges;
        yield* settings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              ...entry,
              config: { ...(entry.config as Record<string, unknown>), setupMode: "existing" },
            },
          })
          .pipe(Effect.mapError((cause) => failure("Could not switch to Codex CLI.", cause)));
        if (retryThreadId === undefined) return;
        yield* Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(changes)).pipe(
          Stream.mapEffect(() => instances.getInstance(instanceId)),
          Stream.filter(
            (instance) =>
              instance?.driverKind === "codex" &&
              instance.auth?.credentialBinding?.owner === "provider",
          ),
          Stream.runHead,
          Effect.timeout("30 seconds"),
          Effect.andThen(retry(retryThreadId)),
          Effect.ignore({ log: true }),
        );
      }).pipe(Effect.scoped);

      const auth = yield* makeCodexCliAuth({
        instanceId,
        credentialKey: `codex-cli-switch:${instanceId}`,
        switchToCli: prepare,
        onChanged: switchInstance,
      });
      return {
        auth,
        start: (input: ProviderAuthStartInput, owner: string) =>
          auth.start(
            owner,
            Effect.sync(() => {
              retryThreadId = input.retryThreadId;
            }),
            "chatgpt",
            undefined,
            input.callbackMode,
          ),
      };
    }),
  });

  return CodexCliSwitch.of({
    start: Effect.fn("CodexCliSwitch.start")((input, owner) =>
      RcMap.get(controllers, input.instanceId).pipe(
        Effect.flatMap(({ start }) => start(input, owner)),
        Effect.scoped,
      ),
    ),
    cancel: Effect.fn("CodexCliSwitch.cancel")((input, owner) =>
      RcMap.get(controllers, input.instanceId).pipe(
        Effect.flatMap(({ auth }) => auth.cancel(owner, input.flowId)),
        Effect.scoped,
      ),
    ),
    subscribe: (input, owner) =>
      Stream.unwrap(
        RcMap.get(controllers, input.instanceId).pipe(
          Effect.map(({ auth }) => auth.subscribe(owner)),
        ),
      ),
  });
});

export const layer = Layer.effect(CodexCliSwitch, make);
