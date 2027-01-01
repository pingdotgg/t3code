import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { beforeEach } from "vite-plus/test";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";

import { OpenCodeSettings } from "../settings.ts";
import type { ProviderCompatibilityLookup } from "@t3tools/provider-core/server/compatibility";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  checkOpenCodeProviderStatus,
  makeOpenCode2CatalogWatch,
  makeOpenCode2ModelLoader,
  openCode2ProviderModels,
  withOpenCode2Catalog,
  withOpenCodeGoKeyRejection,
  type OpenCode2Model,
} from "./status.ts";
import { readOpenCodeGoUsageLimits } from "./usageLimits.ts";
import { probeOpenCodeRuntime } from "./versionProbe.ts";
import {
  OPENCODE_1_RESPONSES,
  OPENCODE_2_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
import { DEFAULT_VARIANT_CHOICE_ID } from "@t3tools/shared/model";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

const DEFAULT_VERSION_STDOUT = "opencode 1.14.19\n";

it.effect("reads Go limits with the instance's XDG credentials and preserves reset times", () =>
  Effect.gen(function* () {
    const resetsAt = "2026-09-17T12:00:00.000Z";
    const limits = yield* readOpenCodeGoUsageLimits({
      enabled: true,
      serverUrl: "",
      environment: { XDG_DATA_HOME: "/instance/data", OPENCODE_API_KEY: "env-key" },
    }).pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          readFileString: (path) => {
            NodeAssert.equal(path, "/instance/data/opencode/auth.json");
            return Effect.succeed(
              JSON.stringify({ "opencode-go": { type: "api", key: "instance-key" } }),
            );
          },
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          NodeAssert.equal(request.url, "https://opencode.ai/zen/go/v1/usage");
          NodeAssert.equal(request.headers.authorization, "Bearer instance-key");
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                usage: {
                  rolling: { percent: 0, resetsAt },
                  weekly: { percent: 10, resetsAt },
                  monthly: { percent: 125, resetsAt },
                },
              }),
            ),
          );
        }),
      ),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    NodeAssert.equal(limits.unavailable, undefined);
    NodeAssert.equal(
      limits.credentialFingerprint,
      "aba48e85c981a8edc1c9fb4575121accc7235fa55d0f8689f66f153de5566a37",
    );
    NodeAssert.deepEqual(
      limits.windows.map(({ kind, usedPercent, resetsAt: reset }) => ({
        kind,
        usedPercent,
        reset,
      })),
      [
        { kind: "session", usedPercent: 0, reset: resetsAt },
        { kind: "weekly", usedPercent: 10, reset: resetsAt },
        { kind: "monthly", usedPercent: 100, reset: resetsAt },
      ],
    );
  }),
);

it.effect(
  "uses the selected public Console key for Go limits, falling back only on auth rejection",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${dataHome}/opencode`);
      yield* fs.writeFileString(
        `${dataHome}/opencode/auth.json`,
        JSON.stringify({ "opencode-go": { type: "api", key: "go-key" } }),
      );
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(`${dataHome}/opencode/opencode.db`)),
        (database) => Effect.sync(() => database.close()),
      );
      database.exec(
        "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, value text, active integer, time_created integer, time_updated integer)",
      );
      const insert = database.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)");
      const window = { percent: 1, resetsAt: "2026-09-17T12:00:00.000Z" };
      const consoleKey = { type: "key", key: "console-key" };
      const fingerprints = new Map([
        ["console-key", "3e45cfde9158185930d4cc7020a4e390895574fd54bd8f9631d23a336bbf94f0"],
        ["go-key", "d0e590e93fc9bd9353f2b993c0c287391cae505da2a78cb698b75418d2f5367e"],
        ["env-key", "25fc7227fe1c3f8765a8f8bf5dd32d3ea866e9c72464fef182493ef72f85d8a3"],
        ["inline-key", "85649de18e63305548b6407e185f708483727ee6189cc4bc9512ddb17e23e776"],
      ]);
      for (const {
        consoleRow = consoleKey,
        active = 1,
        consoleStatus = 200,
        goStatus,
        inline = false,
        environmentKey,
        databaseFile,
        requested,
      } of [
        {
          consoleRow: { ...consoleKey, metadata: { server: "https://opencode.ai/console" } },
          requested: ["console-key"],
        },
        { consoleStatus: 401, requested: ["console-key", "go-key"] },
        { consoleStatus: 403, requested: ["console-key", "go-key"] },
        // A valid Console key (403: no Go subscription) must not be overridden
        // by a stale Go key's 401 into a probeFailed rejection.
        { consoleStatus: 403, goStatus: 401, requested: ["console-key", "go-key"] },
        { consoleStatus: 500, requested: ["console-key"] },
        { active: 0, requested: ["go-key"] },
        { active: 0, environmentKey: "env-key", requested: ["go-key"] },
        { consoleRow: null, environmentKey: "env-key", requested: ["env-key"] },
        {
          consoleRow: {
            type: "oauth",
            methodID: "device",
            access: "token",
            refresh: "refresh",
            expires: 0,
          },
          requested: ["go-key"],
        },
        {
          consoleRow: { ...consoleKey, metadata: { server: "https://console.example" } },
          requested: ["go-key"],
        },
        { inline: true, requested: ["inline-key"] },
        { databaseFile: "selected.db", requested: ["console-key"] },
        { databaseFile: ":memory:", requested: ["go-key"] },
        { active: null, requested: ["console-key"] },
      ]) {
        database.exec("DELETE FROM credential");
        if (consoleRow !== null) {
          insert.run("cred_selected", "opencode", JSON.stringify(consoleRow), active, 2, 2);
          // Legacy selections follow creation order, even when an older key was updated later.
          insert.run(
            "cred_older",
            "opencode",
            JSON.stringify({ type: "key", key: "old-key" }),
            active === null ? null : 0,
            1,
            9,
          );
        }
        insert.run("cred_other", "other", JSON.stringify(consoleKey), 1, 10, 10);
        if (environmentKey !== undefined) {
          const storedGo = JSON.stringify({ type: "key", key: "go-key" });
          insert.run("cred_go", "opencode-go", storedGo, 1, 2, 2);
        }
        if (databaseFile === "selected.db") {
          yield* fs.writeFile(
            `${dataHome}/opencode/selected.db`,
            yield* fs.readFile(`${dataHome}/opencode/opencode.db`),
          );
          database
            .prepare("UPDATE credential SET value = ? WHERE id = 'cred_selected'")
            .run(JSON.stringify({ type: "key", key: "old-key" }));
        }
        const before = yield* fs.readFile(`${dataHome}/opencode/opencode.db`);
        const authorizations: string[] = [];
        const limits = yield* readOpenCodeGoUsageLimits({
          enabled: true,
          serverUrl: "",
          environment: {
            XDG_DATA_HOME: dataHome,
            ...(environmentKey !== undefined ? { OPENCODE_API_KEY: environmentKey } : {}),
            ...(databaseFile !== undefined ? { OPENCODE_DB: databaseFile } : {}),
            ...(inline
              ? { OPENCODE_AUTH_CONTENT: '{"opencode-go":{"type":"api","key":"inline-key"}}' }
              : {}),
          },
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              NodeAssert.equal(request.url, "https://opencode.ai/zen/go/v1/usage");
              const key = (request.headers.authorization ?? "").replace("Bearer ", "");
              authorizations.push(key);
              // The legacy key is expired in the regression; it only works in fallback scenarios.
              const status =
                key === "console-key"
                  ? consoleStatus
                  : goStatus !== undefined && key === "go-key"
                    ? goStatus
                    : requested.includes(key)
                      ? 200
                      : 401;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json(
                    { usage: { rolling: window, weekly: window, monthly: window } },
                    { status },
                  ),
                ),
              );
            }),
          ),
        );
        NodeAssert.deepEqual(authorizations, requested);
        NodeAssert.deepEqual(yield* fs.readFile(`${dataHome}/opencode/opencode.db`), before);
        NodeAssert.deepEqual(
          limits.unavailable,
          consoleStatus === 500
            ? { reason: "probeFailed", message: "OpenCode Go usage request failed (HTTP 500)." }
            : goStatus === 401
              ? { reason: "unsupported" }
              : undefined,
        );
        NodeAssert.equal(limits.windows.length, consoleStatus === 500 || goStatus === 401 ? 0 : 3);
        NodeAssert.equal(
          limits.credentialFingerprint,
          consoleStatus === 500 || goStatus === 401
            ? undefined
            : fingerprints.get(requested.at(-1)!),
        );
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const runtimeMock = {
  state: {
    runVersionError: null as Error | null,
    runVersionPending: false,
    versionStdout: DEFAULT_VERSION_STDOUT,
    inventoryError: null as Error | null,
    connectionError: null as Error | null,
    inventoryCwd: null as string | null,
    startCalls: 0,
    closeCalls: 0,
    sdkClientInputs: [] as Array<{
      baseUrl: string;
      directory: string;
      serverPassword?: string;
    }>,
    inventory: {
      providerList: { connected: [] as string[], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
      skills: [] as unknown[],
    } as unknown,
  },
  reset() {
    this.state.runVersionError = null;
    this.state.runVersionPending = false;
    this.state.versionStdout = DEFAULT_VERSION_STDOUT;
    this.state.inventoryError = null;
    this.state.connectionError = null;
    this.state.inventoryCwd = null;
    this.state.startCalls = 0;
    this.state.closeCalls = 0;
    this.state.sdkClientInputs.length = 0;
    this.state.inventory = {
      providerList: { connected: [], all: [] as unknown[], default: {} },
      agents: [] as unknown[],
      skills: [] as unknown[],
    };
  },
};

const OpenCodeRuntimeTestDouble: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
  startOpenCodeServerProcess: ({ serverPassword, environment }) =>
    Effect.gen(function* () {
      runtimeMock.state.startCalls += 1;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          runtimeMock.state.closeCalls += 1;
        }),
      );
      const effectiveServerPassword = OpenCodeRuntime.resolveOpenCodeServerPassword({
        external: false,
        ...(serverPassword !== undefined ? { serverPassword } : {}),
        ...(environment !== undefined ? { environment } : {}),
      });
      return {
        url: "http://127.0.0.1:4301",
        ...(effectiveServerPassword !== undefined
          ? { serverPassword: effectiveServerPassword }
          : {}),
        version: "1.14.19",
        isRunning: Effect.succeed(true),
        exitCode: Effect.never,
      };
    }),
  connectToOpenCodeServer: ({ serverUrl, serverPassword }) =>
    Effect.gen(function* () {
      if (runtimeMock.state.connectionError) {
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "global.health",
          detail: runtimeMock.state.connectionError.message,
          cause: runtimeMock.state.connectionError,
        });
      }
      if (!serverUrl) {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            runtimeMock.state.closeCalls += 1;
          }),
        );
      }
      return {
        url: serverUrl ?? "http://127.0.0.1:4301",
        ...(serverPassword ? { serverPassword } : {}),
        version: "1.14.19",
        exitCode: null,
        external: Boolean(serverUrl),
      };
    }),
  runOpenCodeCommand: () =>
    runtimeMock.state.runVersionPending
      ? Effect.never
      : runtimeMock.state.runVersionError
        ? Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "runOpenCodeCommand",
              detail: runtimeMock.state.runVersionError.message,
              cause: runtimeMock.state.runVersionError,
            }),
          )
        : Effect.succeed({ stdout: runtimeMock.state.versionStdout, stderr: "", code: 0 }),
  createOpenCodeSdkClient: (input) => {
    runtimeMock.state.sdkClientInputs.push(input);
    return Effect.succeed(
      {} as unknown as Effect.Success<
        ReturnType<OpenCodeRuntime.OpenCodeRuntime["Service"]["createOpenCodeSdkClient"]>
      >,
    );
  },
  loadOpenCodeInventory: () =>
    runtimeMock.state.inventoryError
      ? Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "loadOpenCodeInventory",
            detail: runtimeMock.state.inventoryError.message,
            cause: runtimeMock.state.inventoryError,
          }),
        )
      : Effect.succeed(runtimeMock.state.inventory as OpenCodeRuntime.OpenCodeInventory),
  loadOpenCodeSkills: () => Effect.succeed([]),
};

beforeEach(() => {
  runtimeMock.reset();
});

const layerTest = Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, OpenCodeRuntimeTestDouble).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

// As the instance registry hands them to the driver: a referenced password is already read.
const makeOpenCodeSettings = (overrides?: Partial<OpenCodeSettings>) => {
  const settings = decodeOpenCodeSettings({
    enabled: true,
    binaryPath: "opencode",
    serverUrl: "",
    serverPassword: "",
    customModels: [],
    ...overrides,
  });
  return { ...settings, serverPassword: settingsSecretLiteral(settings.serverPassword) };
};

const checkProvider = Effect.fn("checkProvider")(function* (
  settings: ReturnType<typeof makeOpenCodeSettings>,
  cwd = process.cwd(),
  environment?: NodeJS.ProcessEnv,
  server = replayOpenCodeServer(OPENCODE_1_RESPONSES, settings.serverPassword),
  openCode2Models: Effect.Effect<
    ReadonlyArray<OpenCode2Model>,
    OpenCodeRuntime.OpenCodeRuntimeError
  > = Effect.succeed([]),
  compatibility?: ProviderCompatibilityLookup,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const serverOwner = yield* OpenCodeServerOwner.make({
        binaryPath: settings.binaryPath,
        directory: cwd,
        ...(settings.serverPassword ? { serverPassword: settings.serverPassword } : {}),
        ...(environment ? { environment } : {}),
      });
      const probe = probeOpenCodeRuntime(settings, environment).pipe(
        Effect.provideService(HttpClient.HttpClient, server),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, OpenCodeRuntimeTestDouble),
      );
      return yield* checkOpenCodeProviderStatus(
        settings,
        cwd,
        probe,
        openCode2Models,
        environment,
        compatibility,
      ).pipe(Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner));
    }),
  );
});

it.layer(layerTest)("checkOpenCodeProviderStatus", (it) => {
  it.effect("keeps an empty legacy catalog retryable until connected providers list models", () =>
    Effect.gen(function* () {
      const upstream = { id: "openai", name: "OpenAI", models: {} };
      runtimeMock.state.inventory = {
        providerList: { connected: ["openai"], all: [upstream], default: {} },
        agents: [],
        skills: [],
      };
      const settings = makeOpenCodeSettings();
      const empty = yield* checkProvider(settings);
      NodeAssert.equal(empty.status, "warning");
      NodeAssert.equal(empty.auth.status, "unknown");
      NodeAssert.deepEqual(empty.models, []);

      upstream.models = {
        "gpt-5.4": { id: "gpt-5.4", name: "GPT-5.4", variants: {} },
      };
      const ready = yield* checkProvider(settings);
      NodeAssert.equal(ready.status, "ready");
      NodeAssert.equal(ready.auth.status, "authenticated");
      NodeAssert.deepEqual(
        ready.models.map((model) => model.slug),
        ["openai/gpt-5.4"],
      );
    }),
  );

  it.effect("emits OpenCode variant defaults so trait picker can resolve a visible selection", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  variants: {
                    none: {},
                    low: {},
                    medium: {},
                    high: {},
                    xhigh: {},
                  },
                },
              },
            },
          ],
          default: {},
        },
        agents: [
          { name: "build", hidden: false, mode: "primary" },
          { name: "plan", hidden: false, mode: "primary" },
        ],
      };

      const snapshot = yield* checkProvider(makeOpenCodeSettings());
      const model = snapshot.models.find((entry) => entry.slug === "openai/gpt-5.4");

      NodeAssert.ok(model);
      const variantDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "variant" && descriptor.type === "select",
      );
      NodeAssert.ok(variantDescriptor && variantDescriptor.type === "select");
      NodeAssert.equal(
        variantDescriptor.options.find((option) => option.isDefault === true)?.id,
        "medium",
      );
      NodeAssert.equal(
        variantDescriptor.options.find((option) => option.id === "xhigh")?.label,
        "Extra High",
      );
      const agentDescriptor = model.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "agent" && descriptor.type === "select",
      );
      NodeAssert.ok(agentDescriptor && agentDescriptor.type === "select");
      NodeAssert.equal(
        agentDescriptor.options.find((option) => option.isDefault === true)?.id,
        "build",
      );
    }),
  );

  it.effect("includes OpenCode skills in the provider snapshot", () =>
    Effect.gen(function* () {
      runtimeMock.state.inventory = {
        providerList: {
          connected: ["openai"],
          all: [
            {
              id: "openai",
              name: "OpenAI",
              models: {
                "gpt-5.4": {
                  id: "gpt-5.4",
                  name: "GPT-5.4",
                  variants: {},
                },
              },
            },
          ],
          default: {},
        },
        agents: [],
        skills: [
          {
            name: "openclaw-review",
            description: "Review OpenClaw workflow changes.",
            location: "/Users/test/.agents/skills/openclaw-review/SKILL.md",
          },
          {
            name: "openclaw-triage",
            description: "Triage OpenClaw routing issues.",
            location: "/Users/test/.agents/skills/openclaw-triage/SKILL.md",
          },
          {
            name: "missing-location",
            description: "This incomplete SDK row should be skipped.",
            location: "",
          },
        ],
      };

      const snapshot = yield* checkProvider(makeOpenCodeSettings());

      NodeAssert.deepEqual(
        snapshot.skills.map((skill) => ({
          name: skill.name,
          path: skill.path,
          enabled: skill.enabled,
          shortDescription: skill.shortDescription,
        })),
        [
          {
            name: "openclaw-review",
            path: "/Users/test/.agents/skills/openclaw-review/SKILL.md",
            enabled: true,
            shortDescription: "Review OpenClaw workflow changes.",
          },
          {
            name: "openclaw-triage",
            path: "/Users/test/.agents/skills/openclaw-triage/SKILL.md",
            enabled: true,
            shortDescription: "Triage OpenClaw routing issues.",
          },
        ],
      );
    }),
  );

  it.effect("lists a local OpenCode 2 binary's models in Full access only, never via 1.x", () =>
    Effect.gen(function* () {
      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed([
          { providerID: "opencode", id: "big-pickle", name: "Big Pickle", variants: [] },
          {
            providerID: "opencode",
            id: "space-bunny-free",
            name: "Space Bunny Free",
            variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
          },
          {
            providerID: "opencode-go",
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
          },
        ]),
      );

      NodeAssert.equal(snapshot.status, "ready");
      NodeAssert.equal(snapshot.version, "2.0.18");
      NodeAssert.equal("installedVersion" in snapshot, false);
      NodeAssert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      NodeAssert.equal(snapshot.showInteractionModeToggle, true);
      NodeAssert.deepEqual(
        snapshot.slashCommands.map((command) => command.name),
        ["compact"],
      );
      NodeAssert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["opencode/big-pickle", "opencode-go/deepseek-v4.1-flash", "opencode/space-bunny-free"],
      );
      const variant = snapshot.models.find((model) => model.slug === "opencode/space-bunny-free")
        ?.capabilities?.optionDescriptors?.[0];
      NodeAssert.deepEqual(
        variant?.type === "select" ? variant.options.map((option) => option.id) : [],
        [DEFAULT_VARIANT_CHOICE_ID, "low", "medium", "high", "xhigh"],
      );
      NodeAssert.equal(
        variant?.type === "select"
          ? variant.options.find((option) => option.id === "xhigh")?.label
          : undefined,
        "Extra High",
      );
      const goVariant = snapshot.models.find(
        (model) => model.slug === "opencode-go/deepseek-v4.1-flash",
      )?.capabilities?.optionDescriptors?.[0];
      const goVariantIds =
        goVariant?.type === "select" ? goVariant.options.map((option) => option.id) : [];
      NodeAssert.deepEqual(goVariantIds, [DEFAULT_VARIANT_CHOICE_ID, "low", "high", "max"]);
      NodeAssert.equal(
        goVariant?.type === "select"
          ? goVariant.options.find((option) => option.isDefault)?.id
          : undefined,
        "high",
        "an OpenCode Go model badges the default reasoning variant T3 infers",
      );
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );

  it.effect("marks older releases of a family and deprecated models as legacy", () =>
    Effect.gen(function* () {
      const releases = [
        ["opencode", "opus-4-5", "claude-opus", "2025-11-24", "active"],
        ["opencode", "opus-5-5", "claude-opus", "2026-09-22", "active"],
        ["opencode", "opus-preview", "claude-opus", "2026-10-01", "deprecated"],
        ["opencode", "flash", "flash", "2026-09-10", "active"],
        ["opencode", "flash-free", "flash", "2026-09-10", "active"],
        ["opencode", "big-pickle", undefined, "2025-10-17", "active"],
        ["openrouter", "opus-4-5", "claude-opus", "2025-11-24", "active"],
        ["openrouter", "~vendor/flash-latest", "flash", "2026-09-10", "active", [1, 5]],
        ["openrouter", "vendor/flash-2", "flash", "2026-11-17", "active", [1, 5]],
        ["opencode", "gemini-4-argon", "gemini", "2026-10-13", "active", [2, 10]],
        ["opencode", "gemini-4-carbon", "gemini", "2026-11-10", "active", [2, 10]],
        ["opencode", "gemini-4-hydrogen", "gemini", "2026-11-12", "active", [1.5, 7.5]],
        ["opencode", "muse-wonder-1.0", "muse", "2026-10-12", "active", [4, 20]],
        ["opencode", "muse-ember-1.0", "muse", "2026-11-09", "active", [0.1, 0.5]],
        ["opencode", "llama-3.1-8b", "llama", "2026-07-23", "active", [0.05, 0.08]],
        ["opencode", "llama-3.3-70b", "llama", "2026-12-06", "active", [0.6, 0.8]],
      ] as const;
      const legacySlugs = (
        models: ReadonlyArray<{ readonly slug: string; readonly isLegacy?: boolean | undefined }>,
      ) =>
        models
          .filter((model) => model.isLegacy)
          .map((model) => model.slug)
          .toSorted();
      // One OpenCode `family` can hold several model sizes: Carbon replaces Argon at its price,
      // while Hydrogen, Wonder, Ember and the 8b and 70b Llamas are other sizes.
      const expected = ["opencode/gemini-4-argon", "opencode/opus-4-5", "opencode/opus-preview"];

      runtimeMock.state.inventory = {
        providerList: {
          connected: ["opencode", "openrouter"],
          all: ["opencode", "openrouter"].map((providerID) => ({
            id: providerID,
            name: providerID,
            models: Object.fromEntries(
              releases
                .filter(([provider]) => provider === providerID)
                .map(([, id, family, releaseDate, status, cost]) => [
                  id,
                  {
                    id,
                    name: id,
                    family,
                    release_date: releaseDate,
                    status,
                    variants: {},
                    ...(cost ? { cost: { input: cost[0], output: cost[1] } } : {}),
                  },
                ]),
            ),
          })),
          default: {},
        },
        agents: [],
      };
      NodeAssert.deepEqual(
        legacySlugs((yield* checkProvider(makeOpenCodeSettings())).models),
        expected,
      );

      runtimeMock.state.versionStdout = "opencode v2.0.18\n";
      const openCode2 = yield* checkProvider(
        makeOpenCodeSettings(),
        process.cwd(),
        undefined,
        undefined,
        Effect.succeed(
          releases.map(([providerID, id, family, releaseDate, status, cost]) => ({
            providerID,
            id,
            name: id,
            variants: [],
            family,
            released: Date.parse(releaseDate),
            deprecated: status === "deprecated",
            ...(cost ? { price: `${cost[0]}/${cost[1]}` } : {}),
          })),
        ),
      );
      NodeAssert.deepEqual(legacySlugs(openCode2.models), expected);
    }),
  );
});

it.layer(layerTest)("checkOpenCodeProviderStatus with configured server URL", (it) => {
  it.effect.each(["401 Unauthorized", "status=403 body={}"])(
    "keeps explicit authentication rejection actionable: %s",
    (detail) =>
      Effect.gen(function* () {
        runtimeMock.state.connectionError = new Error(detail);
        const snapshot = yield* checkProvider(
          makeOpenCodeSettings({ serverUrl: "http://127.0.0.1:9999" }),
        );

        NodeAssert.equal(snapshot.status, "error");
        NodeAssert.equal(snapshot.auth.status, "unauthenticated");
        NodeAssert.equal(
          snapshot.message,
          "OpenCode server rejected authentication. Check the server URL and password.",
        );
      }),
  );

  it.effect("routes a configured OpenCode 2 server to the 2.x check, never via 1.x", () =>
    Effect.gen(function* () {
      const settings = makeOpenCodeSettings({
        serverUrl: "http://127.0.0.1:9999",
        serverPassword: "secret-password",
      });
      const snapshot = yield* checkProvider(
        settings,
        process.cwd(),
        undefined,
        replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret-password"),
      );

      NodeAssert.equal(snapshot.status, "warning");
      NodeAssert.equal(snapshot.version, "2.0.18");
      NodeAssert.equal("installedVersion" in snapshot, false);
      NodeAssert.deepEqual(snapshot.supportedRuntimeModes, [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );

  it.effect("reports a version the policy rates broken before loading inventory", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkProvider(
        makeOpenCodeSettings(),
        undefined,
        undefined,
        undefined,
        undefined,
        () =>
          Effect.succeed({
            status: "broken",
            message: null,
            recommendedVersion: null,
            recommendedRange: ">=2.0.18",
          }),
      );

      NodeAssert.equal(snapshot.status, "error");
      NodeAssert.match(snapshot.message ?? "", /OpenCode 1\.14\.19 does not work/);
      NodeAssert.equal(runtimeMock.state.sdkClientInputs.length, 0);
    }),
  );
});

const model = (id: string): OpenCode2Model => ({
  providerID: "github-copilot",
  id,
  name: id,
  variants: [],
});

it.effect("publishes the catalog OpenCode lists after its startup snapshot had settled", () =>
  Effect.gen(function* () {
    const startup = [model("startup-only")];
    const live = [model("live-only")];
    let listed = startup;
    const read = Effect.sync(() => listed);
    const events = yield* Queue.unbounded<{ readonly type: string }>();
    const watch = yield* makeOpenCode2CatalogWatch();
    const seen: Array<ReadonlyArray<OpenCode2Model> | undefined> = [];
    yield* Stream.runForEach(watch.changes, (catalog) =>
      Effect.sync(() => seen.push(catalog)),
    ).pipe(Effect.forkScoped);
    const load = yield* makeOpenCode2ModelLoader(
      watch
        .follow("server", Effect.succeed(Stream.fromQueue(events)), read)
        .pipe(Effect.andThen(read)),
    );
    const check = yield* Effect.forkChild(load);
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(yield* Fiber.join(check), startup);

    // Discovery ends long after two reads agreed, and only the event says so.
    yield* TestClock.adjust("6 seconds");
    listed = live;
    yield* Queue.offer(events, { type: "session.updated" });
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(seen.at(-1), startup);
    yield* Queue.offer(events, { type: "model.updated" });
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(seen.at(-1), live);
  }),
);

it.effect("keeps the last listed catalog once its server has stopped", () =>
  Effect.gen(function* () {
    const live = [model("live-only")];
    let running = true;
    const read = Effect.suspend(() =>
      running
        ? Effect.succeed(live)
        : Effect.fail(
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "model.list",
              detail: "stopped",
            }),
          ),
    );
    const events = yield* Queue.unbounded<{ readonly type: string }, "closed">();
    const watch = yield* makeOpenCode2CatalogWatch();
    const seen: Array<ReadonlyArray<OpenCode2Model> | undefined> = [];
    yield* Stream.runForEach(watch.changes, (catalog) =>
      Effect.sync(() => seen.push(catalog)),
    ).pipe(Effect.forkScoped);
    const follow = watch.follow("server", Effect.succeed(Stream.fromQueue(events)), read);
    yield* follow;
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(seen.at(-1), live);

    running = false;
    yield* Queue.offer(events, { type: "model.updated" });
    yield* Queue.fail(events, "closed");
    yield* TestClock.adjust("10 seconds");
    NodeAssert.deepEqual(seen.at(-1), live);

    // The next check's read follows the restarted server instead of the ended stream.
    running = true;
    const restarted = yield* Queue.unbounded<{ readonly type: string }>();
    const next = [model("after-restart")];
    yield* watch.follow(
      "server",
      Effect.succeed(Stream.fromQueue(restarted)),
      Effect.succeed(next),
    );
    yield* TestClock.adjust("1 second");
    NodeAssert.deepEqual(seen.at(-1), next);
  }),
);

it("marks a default OpenCode 2 model so clients do not take the alphabetically first one", () => {
  // OpenCode Go's Beam Contributor sorts first by name, is free, and trains on request data.
  const catalog: ReadonlyArray<OpenCode2Model> = [
    { providerID: "openai", id: "gpt-5.5", name: "GPT 5.5", variants: [] },
    { providerID: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", variants: [] },
    {
      providerID: "opencode-go",
      id: "beam-contributor",
      name: "Beam Contributor",
      providerName: "OpenCode Go",
      variants: [],
      price: "0/0",
    },
  ];
  const models = openCode2ProviderModels({ customModels: [] }, catalog);
  const resolved =
    models.find((model) => model.isDefault && !model.isCustom) ??
    models.find((model) => !model.isCustom);

  NodeAssert.notEqual(resolved?.slug, "opencode-go/beam-contributor");
  NodeAssert.ok(models.some((model) => model.isDefault));
});

it("does not report authenticated when every OpenCode Go key is rejected", () => {
  const ready = {
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    message: "OpenCode 2.7.0 lists 134 models.",
    models: [{ slug: "opencode-go/model" }],
  };
  const rejected = {
    checkedAt: "2027-01-01T00:00:00.000Z",
    windows: [],
    unavailable: {
      reason: "probeFailed" as const,
      message: "OpenCode Go usage request failed (HTTP 401). Check the OpenCode Go API key.",
    },
  };

  const degraded = withOpenCodeGoKeyRejection(ready, rejected);
  NodeAssert.equal(degraded.status, "warning");
  NodeAssert.equal(degraded.auth.status, "unknown");
  NodeAssert.match(degraded.message ?? "", /HTTP 401/);
  NodeAssert.deepEqual(degraded.models, ready.models);

  // A valid Zen key without a Go subscription (403/unsupported) and a usage
  // network failure must not degrade a ready provider.
  for (const usageLimits of [
    { ...rejected, unavailable: { reason: "unsupported" as const } },
    {
      ...rejected,
      unavailable: {
        reason: "probeFailed" as const,
        message: "OpenCode could not read workspace usage.",
      },
    },
  ]) {
    NodeAssert.deepEqual(withOpenCodeGoKeyRejection(ready, usageLimits), ready);
  }

  // A catalog published after the check must not raise the degraded snapshot
  // back to ready/authenticated, but its models still update.
  const snapshot = {
    ...degraded,
    version: "2.7.0",
    usageLimits: rejected,
  } as unknown as ServerProvider;
  const published = withOpenCode2Catalog(snapshot, { customModels: [], serverUrl: "" }, [
    { providerID: "opencode-go", id: "model", name: "Model", variants: [] },
  ]);
  NodeAssert.equal(published.status, "warning");
  NodeAssert.equal(published.auth.status, "unknown");
  NodeAssert.equal(published.models.length, 1);

  // resolveUsageLimitsAfterProbe retains the previous successful limits when
  // a probe fails, dropping the 401 marker from usageLimits; the degraded
  // snapshot itself must still not be raised by a catalog publish.
  const retained = {
    ...snapshot,
    usageLimits: { checkedAt: rejected.checkedAt, windows: [] },
  } as unknown as ServerProvider;
  const republished = withOpenCode2Catalog(retained, { customModels: [], serverUrl: "" }, [
    { providerID: "opencode-go", id: "model", name: "Model", variants: [] },
  ]);
  NodeAssert.equal(republished.status, "warning");
  NodeAssert.equal(republished.auth.status, "unknown");
  NodeAssert.equal(republished.models.length, 1);

  // An empty-catalog warning carrying a current 401 rejection must show the
  // rejection once models arrive, not keep saying none were listed.
  const emptyCatalog = {
    status: "warning" as const,
    auth: { status: "unknown" as const },
    message: "OpenCode 2 is running, but it did not list any models yet.",
    models: [],
    version: "2.7.0",
    usageLimits: rejected,
  } as unknown as ServerProvider;
  const emptyPublished = withOpenCode2Catalog(emptyCatalog, { customModels: [], serverUrl: "" }, [
    { providerID: "opencode-go", id: "model", name: "Model", variants: [] },
  ]);
  NodeAssert.equal(emptyPublished.status, "warning");
  NodeAssert.equal(emptyPublished.auth.status, "unknown");
  NodeAssert.match(emptyPublished.message ?? "", /HTTP 401/);
  NodeAssert.equal(emptyPublished.models.length, 1);

  // An external server owns its credentials: its usage read can surface an
  // upstream "(HTTP 401)" message, but that must not degrade the snapshot.
  const external = {
    ...ready,
    version: "2.7.0",
    usageLimits: rejected,
  } as unknown as ServerProvider;
  const externalPublished = withOpenCode2Catalog(
    external,
    { customModels: [], serverUrl: "https://opencode.example.com" },
    [{ providerID: "opencode-go", id: "model", name: "Model", variants: [] }],
  );
  NodeAssert.equal(externalPublished.status, "ready");
  NodeAssert.equal(externalPublished.auth.status, "authenticated");
});
