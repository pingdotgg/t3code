import {
  EnvironmentId,
  ProviderInstanceId,
  ServerSettings,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Story } from "effect/ui/testing";

import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import type { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";
import {
  ProviderAdvancedSettings,
  SaveServerSettings,
  TextGeneratorsSettings,
  UsageSourcesSettings,
} from "./AgentsProviderSections.ts";

const environmentId = EnvironmentId.make("env-fake");
const generatorId = ProviderInstanceId.make("openai-fake");
const sourceId = UsageLimitSourceId.make("cliproxy-hub-fake");

const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

const settingsWith = (patch: unknown): AgentsProviderSettings => ({
  settings: decodeSettings(patch),
  managedPolicy: null,
  projectProviderOverrides: true,
});

const environment: AgentsEnvironment = {
  environmentId,
  environmentLabel: "Fake Machine",
  serverVersion: "0.0.0",
  platform: "darwin",
  cwd: "/tmp/fake",
  providers: [],
  providerInstances: {},
  hiddenModels: {},
  secretProviderSettings: false,
  secretProviders: [],
  enableAgentBrowserAccess: false,
  enableDeviceSupport: false,
  enableAgentDeviceAccess: false,
  projectSettingsOverrides: {},
  offeredSourceControlProviders: {},
};

const sectionProps = { serverSummary: null, projects: [], environmentId };

describe("ProviderAdvancedSettings", () => {
  it.effect("saves the idle compaction mode the way apps/web does, without the legacy switch", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProviderAdvancedSettings, sectionProps);
      s.loaded("settings", settingsWith({ idleCompaction: "onReturn" }))
        .send({ _tag: "ChangedIdleCompaction", mode: "off" })
        .expectExact(SaveServerSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, { patch: { idleCompaction: "off" } });
      s.resolve(SaveServerSettings, undefined);
    }),
  );

  it.effect("saves a committed health check interval as a custom override", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProviderAdvancedSettings, sectionProps);
      s.loaded("settings", settingsWith({}))
        .send({ _tag: "ChangedHealthInterval", seconds: 120 })
        .expectExact(SaveServerSettings);
      const saved = JSON.stringify(s.pending[0]?.command.args);
      assert.include(saved, '"profile":"custom"');
      assert.include(saved, '"providerHealthRefreshInterval"');
      s.resolve(SaveServerSettings, undefined);
    }),
  );
});

describe("TextGeneratorsSettings", () => {
  const withGenerator = settingsWith({
    textGenerators: {
      [generatorId]: { kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
    },
  });

  it.effect("removes a generator only after the confirm dialog's Remove", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded("settings", withGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "RequestedOpenMenu", id: generatorId })
        .send({ _tag: "PickedMenuItem", id: generatorId, value: "remove" });
      assert.strictEqual(s.model.removing, generatorId);
      assert.isNull(s.model.menu);
      s.expectNone().send({ _tag: "PressedConfirmRemove" }).expectExact(SaveServerSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        patch: { textGenerators: { [generatorId]: null } },
      });
      s.resolve(SaveServerSettings, undefined);
    }),
  );

  it.effect("opens the models dialog from the menu with an empty search", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.given((model) => ({ ...model, modelsQuery: "stale" }))
        .loaded("settings", withGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "PickedMenuItem", id: generatorId, value: "models" });
      assert.strictEqual(s.model.showingModels, generatorId);
      assert.strictEqual(s.model.modelsQuery, "");
    }),
  );
});

describe("UsageSourcesSettings", () => {
  it.effect("removes a source only after the confirm dialog's Remove", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UsageSourcesSettings, { environmentId });
      s.loaded(
        "settings",
        settingsWith({
          usageLimitSources: {
            [sourceId]: { kind: "cliproxy", url: "https://hub.example.test:8318" },
          },
        }),
      )
        .loaded("environment", environment)
        .send({ _tag: "PressedRemove", id: sourceId })
        .expectNone()
        .send({ _tag: "PressedConfirmRemove" })
        .expectExact(SaveServerSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        patch: { usageLimitSources: { [sourceId]: null } },
      });
      s.resolve(SaveServerSettings, undefined);
    }),
  );
});
