import { ProviderInstanceId, TraeCliSettings } from "@t3tools/contracts";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexReplay from "effect-codex-app-server/replay";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  parseTraeCliAccount,
  parseTraeCliModels,
  normalizeTraeCliPayload,
  traeCliAppServerArgs,
  traeCliEnvironment,
  traeCliModelsWithCustom,
  applyTraeCliModelSelection,
} from "./TraeCliProvider.ts";

const decodeSettings = Schema.decodeSync(TraeCliSettings);
const customSettings = decodeSettings({ customModels: ["custom-model"] });

describe("TRAE native protocol", () => {
  it.effect.each([
    { maxMode: false, code: -32601 },
    { maxMode: true, code: -32601 },
    { maxMode: false, code: -32602 },
  ])("handles unavailable settings updates (Max: $maxMode, code: $code)", ({ maxMode, code }) =>
    Effect.gen(function* () {
      const client = yield* CodexClient.CodexAppServerClient;
      const result = yield* applyTraeCliModelSelection(client, "legacy-thread", {
        instanceId: ProviderInstanceId.make("traecli"),
        model: "GPT-5.6-Luna",
        options: [{ id: "maxMode", value: maxMode }],
      }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result));
      if (!Result.isFailure(result)) return;
      if (code === -32601) {
        const failure = makeProviderFailure({ cause: result.failure });
        assert.include(failure.message, "traecli update");
        assert.notInclude(failure.message, "Private CLI detail");
      } else {
        assert.equal(result.failure._tag, "CodexAppServerRequestError");
      }
    }).pipe(
      Effect.provide(
        CodexReplay.layerReplay({
          provider: "codex",
          protocol: "codex.app-server",
          version: "0.144.0",
          scenario: "trae-legacy-settings",
          entries: [
            {
              type: "expect_outbound",
              frame: {
                id: 1,
                method: "thread/settings/update",
                params: {
                  threadId: "legacy-thread",
                  model: "GPT-5.6-Luna",
                  modelBackendVariant: maxMode ? "max" : "standard",
                },
              },
            },
            {
              type: "emit_inbound",
              frame: { id: 1, error: { code, message: "Private CLI detail" } },
            },
          ],
        }),
      ),
    ),
  );
  it.effect("switches Max per thread and explicitly restores the standard backend", () =>
    Effect.gen(function* () {
      const selections = [
        { threadId: "thread-a", value: true, backend: "max" },
        { threadId: "thread-b", value: undefined, backend: "standard" },
        { threadId: "thread-a", value: false, backend: "standard" },
        { threadId: "thread-a", value: undefined, backend: "standard" },
      ];
      const driver = yield* CodexReplay.makeReplayDriver({
        provider: "codex",
        protocol: "codex.app-server",
        version: "0.144.0",
        scenario: "trae-max-mode",
        entries: selections.flatMap(({ threadId, backend }, index) => [
          {
            type: "expect_outbound" as const,
            frame: {
              id: index + 1,
              method: "thread/settings/update",
              params: { threadId, model: "seed-code", modelBackendVariant: backend },
            },
          },
          { type: "emit_inbound" as const, frame: { id: index + 1, result: {} } },
        ]),
      });
      yield* Effect.gen(function* () {
        const client = yield* CodexClient.CodexAppServerClient;
        for (const { threadId, value } of selections) {
          yield* applyTraeCliModelSelection(client, threadId, {
            instanceId: ProviderInstanceId.make("traecli"),
            model: "seed-code",
            options: value === undefined ? [] : [{ id: "maxMode", value }],
          });
        }
        yield* applyTraeCliModelSelection(client, "thread-a", undefined);
        const state = yield* Ref.get(driver.state);
        assert.isNull(state.failure);
        assert.equal(state.cursor, driver.transcript.entries.length);
      }).pipe(Effect.provide(CodexReplay.layerReplayWithDriver(driver)));
    }),
  );
  it("adds only missing shared-protocol metadata without changing native identity", () => {
    const thread = { id: "native-trae-thread", turns: [] };
    assert.deepEqual(normalizeTraeCliPayload("thread/start", { thread }), {
      thread: { ...thread, projectId: null },
    });
    assert.deepEqual(
      normalizeTraeCliPayload("thread/started", {
        thread: { ...thread, projectId: "native-project" },
      }),
      { thread: { ...thread, projectId: "native-project" } },
    );
    assert.deepEqual(normalizeTraeCliPayload("thread/list", { data: [thread], nextCursor: null }), {
      data: [{ ...thread, projectId: null }],
      nextCursor: null,
    });
    assert.deepEqual(
      normalizeTraeCliPayload("remoteControl/status/changed", {
        installationId: "trae",
        status: "disabled",
      }),
      { installationId: "trae", status: "disabled", serverName: "TRAE" },
    );
    assert.strictEqual(normalizeTraeCliPayload("turn/start", null), null);
  });
  it("launches app-server over stdio and keeps the TRAE home separate", () => {
    const settings = decodeSettings({ homePath: "/accounts/trae" });
    assert.deepEqual(traeCliAppServerArgs('-c "model=gpt 5"'), [
      "app-server",
      "--stdio",
      "-c",
      "model=gpt 5",
    ]);
    assert.deepEqual(
      traeCliEnvironment(settings, {
        CODEX_HOME: "/accounts/codex",
        TRAE_HOME: "/old",
        PATH: "/bin",
      }),
      {
        CODEX_HOME: "/accounts/codex",
        TRAE_HOME: "/accounts/trae",
        PATH: "/bin",
      },
    );
    assert.equal(settings.binaryPath, "traecli");
  });

  it.effect.each([
    {
      account: { type: "trae", userId: "trae-user" },
      expected: { status: "authenticated", type: "trae", label: "trae-user" },
    },
    { account: { type: "apiKey" }, expected: { status: "authenticated", type: "apiKey" } },
    { account: null, expected: { status: "unauthenticated" } },
  ] as const)("reads native account $account", ({ account, expected }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* parseTraeCliAccount({ requiresOpenaiAuth: true, account }), expected);
      assert.deepEqual(yield* parseTraeCliAccount({ requiresOpenaiAuth: false }), {
        status: "unknown",
      });
    }),
  );

  it.effect("keeps native model defaults, effort choices, and pagination", () =>
    Effect.gen(function* () {
      const page = yield* parseTraeCliModels({
        data: [
          {
            model: "seed-code",
            displayName: "Seed Code",
            isDefault: true,
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "Quick" },
              { reasoningEffort: "high", description: "Thorough" },
            ],
            traeBusiness: { backendVariants: ["native"] },
            businessMetadata: {
              variants: {
                max_key: "seed-code__max",
                standard_context_window: 200_000,
                max_context_window: 1_000_000,
              },
            },
          },
        ],
        nextCursor: "page-2",
      });
      assert.equal(page.nextCursor, "page-2");
      const model = page.models[0]!;
      assert.equal(model.slug, "seed-code");
      assert.isTrue(model.isDefault);
      assert.deepEqual(model.capabilities?.optionDescriptors?.[0], {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select",
        currentValue: "high",
        options: [
          { id: "low", label: "Low", description: "Quick", isDefault: false },
          { id: "high", label: "High", description: "Thorough", isDefault: true },
        ],
      });
      assert.deepEqual(model.capabilities?.optionDescriptors?.[1], {
        id: "maxMode",
        label: "Max Mode",
        type: "boolean",
        currentValue: false,
        description: "200K → 1M",
      });
      for (const businessMetadata of [undefined, { variants: { max_key: null } }]) {
        const standard = yield* parseTraeCliModels({
          data: [
            {
              model: "standard",
              displayName: "Standard",
              isDefault: false,
              ...(businessMetadata ? { businessMetadata } : {}),
            },
          ],
        });
        assert.deepEqual(standard.models[0]?.capabilities?.optionDescriptors, []);
      }
      const models = traeCliModelsWithCustom(page.models, customSettings);
      assert.deepEqual(models[0]?.capabilities, model.capabilities);
      assert.deepEqual(models[1]?.capabilities, {
        ...model.capabilities,
        optionDescriptors: model.capabilities?.optionDescriptors?.filter(
          ({ id }) => id !== "maxMode",
        ),
      });
      assert.deepEqual(
        models.map((entry) => entry.supportsTextGeneration),
        [false, false],
      );
    }),
  );
});
