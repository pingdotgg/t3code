import {
  EnvironmentId,
  ProviderInstanceId,
  SecretProviderId,
  ServerSettings,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Story } from "effect/ui/testing";

import type { AgentsEnvironment } from "../../domain/settings/AgentsModel.ts";
import type { AgentsProviderSettings } from "../../domain/settings/AgentsProvidersModel.ts";
import { AgentsProvidersRequestError } from "../../services/settings/AgentsProvidersApi.ts";
import {
  CheckTextGenerator,
  ProviderAdvancedSettings,
  SaveServerSettings,
  TestTextGeneratorModel,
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
  canManageProviders: true,
  canReadThreads: true,
  canOperateThreads: true,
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
  secretSources: [],
  secretSourceCheck: false,
  textGeneratorUpdates: true,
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

  it.effect("saves the environment's automatic provider CLI updates, as apps/web (#55152)", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ProviderAdvancedSettings, sectionProps);
      s.loaded("settings", settingsWith({}))
        .send({ _tag: "ToggledAutoUpdate", enabled: true })
        .expectExact(SaveServerSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, { patch: { autoUpdateProviders: true } });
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
  const usingGenerator = settingsWith({
    textGenerators: {
      [generatorId]: { kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
    },
    textGenerationModelSelection: { instanceId: generatorId, model: "gpt-4o-mini" },
  });

  it.effect("tests a task's generator model and keeps the answer for that model", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded("settings", usingGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "PressedTestTask", task: "textGenerationModelSelection" })
        .expectExact(TestTextGeneratorModel);
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: generatorId, model: "gpt-4o-mini" });
      assert.deepStrictEqual(s.model.testing, ["textGenerationModelSelection"]);
      s.resolve(TestTextGeneratorModel, undefined);
      assert.deepStrictEqual(s.model.testing, []);
      assert.deepStrictEqual(s.model.testResults.textGenerationModelSelection, {
        key: `${generatorId}:gpt-4o-mini`,
        error: null,
      });
    }),
  );

  it.effect("shows the server's reason when the model doesn't answer", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded("settings", usingGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "PressedTestTask", task: "sourceControlWriterModelSelection" })
        .expectExact(TestTextGeneratorModel)
        .fail(
          TestTextGeneratorModel,
          new AgentsProvidersRequestError({
            operation: "testTextGeneratorModel",
            cause: new Error("Invalid API key"),
          }),
        );
      assert.strictEqual(
        s.model.testResults.sourceControlWriterModelSelection?.error,
        "Invalid API key",
      );
    }),
  );

  it.effect("toggles a generator as an update, so it can't bring back one removed meanwhile", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded("settings", withGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "ToggledGenerator", id: generatorId, enabled: false })
        .expectExact(SaveServerSettings);
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        patch: {
          textGenerators: {
            [generatorId]: {
              update: {
                kind: "openaiCompatible",
                apiKey: "",
                baseUrl: "https://api.openai.com/v1",
                enabled: false,
              },
            },
          },
        },
      });
      s.resolve(SaveServerSettings, undefined);
    }),
  );

  it.effect("won't save an edited generator that was removed during the check", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded("settings", withGenerator)
        .loaded("environment", environment)
        .keepPending("models")
        .send({ _tag: "PressedEdit", id: generatorId })
        .send({ _tag: "PressedConnect" });
      assert.isTrue(s.model.draft?.checking);
      s.loaded("settings", settingsWith({})).resolve(CheckTextGenerator, 3).expectNone();
      assert.isFalse(s.model.draft?.checking);
      assert.strictEqual(s.model.draft?.step, 0);
      s.send({ _tag: "PressedConnect" }).expectNone();
    }),
  );

  it.effect("doesn't test an agent's model, which would start a whole session", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TextGeneratorsSettings, { environmentId });
      s.loaded(
        "settings",
        settingsWith({
          textGenerationModelSelection: { instanceId: "codex", model: "gpt-fake" },
        }),
      )
        .loaded("environment", environment)
        .send({ _tag: "PressedTestTask", task: "textGenerationModelSelection" })
        .expectNone();
    }),
  );
});

describe("UsageSourcesSettings", () => {
  it.effect("saves a hub's key as the picked secret provider reference", () =>
    Effect.gen(function* () {
      const reference = { provider: SecretProviderId.make("vault-fake"), reference: "hub/key" };
      const s = yield* Story.make(UsageSourcesSettings, { environmentId });
      s.loaded("settings", settingsWith({}))
        .loaded("environment", environment)
        .send({ _tag: "PressedAddSource", kind: "cliproxy" })
        .send({ _tag: "ChangedDraftUrl", value: "https://hub.example.test:8318" })
        .send({ _tag: "ChangedDraftKeyReference", secret: reference })
        .send({ _tag: "PressedSaveDraft" })
        .expectExact(SaveServerSettings);
      assert.deepStrictEqual(
        JSON.stringify(s.pending[0]?.command.args).includes('"reference":"hub/key"'),
        true,
      );
      s.resolve(SaveServerSettings, undefined);
    }),
  );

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
