import { it } from "@effect/vitest";
import { type ModelSelection, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "./TextGeneration.ts";
import * as TextGenerators from "./TextGenerators.ts";

it.effect("a provider update does not hold a branch name past its timeout", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex");
    const driverKind = ProviderDriverKind.make("codex");
    const calls: ModelSelection[] = [];
    const instance = {
      instanceId,
      driverKind,
      continuationIdentity: { driverKind, continuationKey: instanceId },
      displayName: undefined,
      enabled: true,
      snapshot: {
        getSnapshot: Effect.succeed({
          instanceId,
          driver: driverKind,
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          version: null,
          checkedAt: "1970-01-01T00:00:00Z",
          models: [],
          slashCommands: [],
          skills: [],
        }),
      } as unknown as ProviderInstance["snapshot"],
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: TextGenerationOperations.fromRunner("Test", (request) =>
        Effect.sync(() => calls.push(request.modelSelection)).pipe(
          Effect.andThen(
            TextGenerationOperations.decodeJsonReply(
              request,
              "Test",
              JSON.stringify({ branch: "named" }),
            ),
          ),
        ),
      ),
    } satisfies ProviderInstance;
    const gate = ProviderInstallationGate.make({
      isInstalling: () => Effect.succeed(false),
      hold: () => Effect.void,
    });
    const service = yield* TextGeneration.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([instance]),
            getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
          }),
          Layer.mock(TextGenerators.TextGenerators)({ runner: () => Effect.undefined }),
          Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({}),
          Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, gate),
          ServerSettings.layerTest(),
        ),
      ),
    );
    const installing = yield* Deferred.make<void>();
    const update = yield* gate
      .update(
        [instanceId],
        Deferred.succeed(installing, undefined).pipe(Effect.andThen(Effect.never)),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(installing);
    const generate = service.generateBranchName({
      cwd: "/tmp",
      message: "hello",
      modelSelection: { instanceId, model: "chat-model" },
      responseTimeout: "20 seconds",
    });

    const blocked = yield* generate.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("20 seconds");
    expect((yield* Fiber.join(blocked)).detail).toBe("Timed out after 20 seconds.");
    expect(calls).toEqual([]);

    yield* Fiber.interrupt(update);
    expect((yield* generate).branch).toContain("named");
  }),
);
