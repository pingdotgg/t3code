import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Calls from "../../../testkit/story/Calls.ts";
import * as StubAdapter from "../../../testkit/story/StubAdapter.ts";
import * as ServerConfig from "../../config.ts";
import * as Installation from "../../provider/ProviderInstallationGate.ts";
import * as Registry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Clerk from "./clerk.ts";
import * as Crystals from "./service.ts";

const primary = ProviderInstanceId.make("codex");
const spare = ProviderInstanceId.make("claudeAgent");
const model = "crystal-model";
const checkedAt = "1970-01-01T00:00:00Z";
const definition = { value: "A search index", sources: ["m1"] };

function provider(
  instanceId: ProviderInstanceId,
  usedPercent: number,
  calls: ModelSelection[],
): ProviderInstance {
  const driver = ProviderDriverKind.make(instanceId);
  const snapshot: ServerProvider = {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt,
    models: [{ slug: model, name: model, isCustom: true, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [{ id: "primary", kind: "session", label: "5h", usedPercent }],
    },
  };
  return {
    instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: instanceId },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null }),
      getSnapshot: Effect.succeed(snapshot),
      refresh: Effect.succeed(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: StubAdapter.make({
      key: instanceId,
      config: { driver },
      calls: Calls.make(Quiescence.makeController().tracker),
      turns: new Map(),
    }),
    textGeneration: TextGenerationOperations.fromRunner("Test", (request) => {
      expect(request.modelSelection.instanceId).toBe(instanceId);
      calls.push(request.modelSelection);
      const reply =
        request.operation === "extractCrystalTerms" ? { terms: ["Quartz"] } : { definition };
      return TextGenerationOperations.decodeJsonReply(request, "Test", JSON.stringify(reply));
    }),
  };
}

it.effect.each([
  { behavior: "prefers the unexhausted account", usage: 100, hasSpare: true, expected: spare },
  {
    behavior: "uses the sole authenticated account at 100% usage",
    usage: 100,
    hasSpare: false,
    expected: primary,
  },
  {
    behavior: "omits chat options for both structured operations",
    usage: 10,
    hasSpare: false,
    expected: primary,
  },
])("CrystalClerk $behavior", ({ usage, hasSpare, expected }) => {
  const calls: ModelSelection[] = [];
  const instances = [provider(primary, usage, calls)];
  if (hasSpare) instances.push(provider(spare, 10, calls));
  const layer = Clerk.layer.pipe(
    Layer.updateService(Registry.ProviderInstanceRegistry, (registry) => ({
      ...registry,
      listInstances: Effect.succeed(instances),
    })),
    Layer.provide(Registry.layerEmpty),
    Layer.provide(Installation.layer),
    Layer.provide(
      ServerSettings.layerTest({
        textGenerationModelSelection: {
          instanceId: primary,
          model,
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "crystal-clerk-" })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected HTTP request")),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.merge(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  );
  return Effect.gen(function* () {
    const clerk = yield* Crystals.CrystalModels;
    const draft = yield* clerk.prefillChecklist!({
      crystal: {
        id: "quartz",
        name: "Quartz",
        origin: "seed",
        stage: "candidate",
        type: "concept",
        slot: null,
        dormant: false,
        notified: false,
        checklist: {},
        createdAt: checkedAt,
        updatedAt: checkedAt,
        formalAt: null,
      },
      fields: ["definition"],
      materials: [{ source: "note:1", text: "Quartz is a search index.", at: checkedAt }],
    });
    expect(draft).toEqual({ definition });
    expect(yield* clerk.generateTerms!("Quartz is a search index.")).toEqual(["Quartz"]);
    const selection = { instanceId: expected, model };
    expect(calls).toStrictEqual([selection, selection]);
  }).pipe(Effect.provide(layer));
});
