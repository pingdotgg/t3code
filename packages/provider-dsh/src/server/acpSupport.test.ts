import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { ACP_EMPTY_OPTION_VALUE } from "@t3tools/provider-acp/server/sessionConfig";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { DshSettings } from "../settings.ts";

const decodeDshSettings = Schema.decodeUnknownSync(DshSettings);
import {
  applyDshModelSelection,
  buildDshAcpArgs,
  buildDshProcessEnvironment,
  DSH_DEFAULT_MODEL_SLUG,
  dshLaunchPermissionMode,
  dshPermissionDisposition,
  extractDshCatalogFromConfigOptions,
  isDshNodeVersionSupported,
  parseDshAcpModelValue,
  parseNodeVersion,
  resolveDshHomePath,
  stripAmbientDshEnvironment,
  toDshAcpModelValue,
  withDshIsolatedProbePatch,
  withDshLaunchModeGuard,
} from "./acpSupport.ts";
import { dshPromptFailure, makeDshAdapterV2 } from "./adapter.ts";

const editRequest = {
  sessionId: "dsh-session-01",
  toolCall: { toolCallId: "tool-1", kind: "edit", title: "Write notes.md" },
  options: [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

describe("dsh environment and home isolation", () => {
  it("strips ambient DeepSeek and DSH environment variables", () => {
    const cleaned = stripAmbientDshEnvironment({
      PATH: "/usr/bin",
      DEEPSEEK_API_KEY: "ambient-secret",
      deepseek_base_url: "https://ambient.example",
      DSH_HOME: "/home/user/.dsh",
      DSH_PERMISSION_MODE: "danger-full-access",
      KEEP_ME: "yes",
    });
    assert.deepEqual(cleaned, { PATH: "/usr/bin", KEEP_ME: "yes" });
  });

  it.effect("defaults to an isolated per-instance DSH_HOME and honors explicit homePath", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const isolated = resolveDshHomePath({
        instanceId: "dsh-work",
        configuredHomePath: "",
        stateDir: "/var/lib/t3",
        userHomeDir: "/home/alice",
        path,
      });
      assert.equal(isolated, path.join("/var/lib/t3", "providers", "dsh", "dsh-work"));

      const shared = resolveDshHomePath({
        instanceId: "dsh-work",
        configuredHomePath: "~/.dsh",
        stateDir: "/var/lib/t3",
        userHomeDir: "/home/alice",
        path,
      });
      assert.equal(shared, path.resolve("/home/alice/.dsh"));

      const env = buildDshProcessEnvironment({
        settings: { apiKey: "sk-test", baseUrl: "https://proxy.example" },
        mergedEnvironment: { PATH: "/usr/bin" },
        dshHome: isolated,
        permissionMode: "workspace-write",
      });
      assert.equal(env.DSH_HOME, isolated);
      assert.equal(env.DEEPSEEK_API_KEY, "sk-test");
      assert.equal(env.DEEPSEEK_BASE_URL, "https://proxy.example");
      assert.equal(env.DSH_PERMISSION_MODE, "workspace-write");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("dsh launch args and probe patch isolation", () => {
  it("prepends --profile acp unless launchArgs already selects a profile", () => {
    assert.deepEqual(buildDshAcpArgs(""), ["--profile", "acp"]);
    assert.deepEqual(buildDshAcpArgs('--patch "/tmp/a b.yml"'), [
      "--profile",
      "acp",
      "--patch",
      "/tmp/a b.yml",
    ]);
    assert.deepEqual(buildDshAcpArgs("--profile custom-acp --patch ./p.yml"), [
      "--profile",
      "custom-acp",
      "--patch",
      "./p.yml",
    ]);
    assert.deepEqual(buildDshAcpArgs("acp --patch ./p.yml"), ["acp", "--patch", "./p.yml"]);
  });

  it.effect("writes an isolated probe patch before any -- separator", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const isolated = yield* withDshIsolatedProbePatch(["--profile", "acp", "--", "--extra"]);
      const patchIndex = isolated.args.indexOf("--patch");
      assert.isTrue(patchIndex > 0);
      assert.isTrue(patchIndex < isolated.args.indexOf("--"));
      const patchPath = isolated.args[patchIndex + 1]!;
      const parsed = JSON.parse(yield* fs.readFileString(patchPath)) as Array<{
        id: string;
        disabled?: boolean;
        config?: { root?: string };
      }>;
      assert.equal(parsed[0]?.id, "session-persistence-jsonl");
      assert.isTrue(parsed[0]?.config?.root?.startsWith(isolated.cwd));
      assert.equal(parsed[1]?.id, "session-projection-cache");
      assert.equal(parsed[1]?.disabled, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("dsh permission modes and fail-closed launch guard", () => {
  it("maps full-access only when no explicit policy overrides restrict it", () => {
    const full = ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/work",
    });
    assert.equal(dshLaunchPermissionMode(full), "danger-full-access");
    assert.equal(dshPermissionDisposition(full, editRequest), "allow");

    const confined = ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: "/work",
      approvalPolicy: "on-request",
    });
    assert.equal(dshLaunchPermissionMode(confined), "workspace-write");
    assert.equal(dshPermissionDisposition(confined, editRequest), "ask");

    const unoffered = ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: "/work",
    });
    assert.equal(dshLaunchPermissionMode(unoffered), "workspace-write");
    assert.equal(dshPermissionDisposition(unoffered, editRequest), "ask");
  });

  it.effect("rejects mid-session permission mode changes fail-closed", () =>
    Effect.gen(function* () {
      const baseRuntime = {
        setMode: () => Effect.succeed({}),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const guarded = withDshLaunchModeGuard(baseRuntime, "danger-full-access");

      yield* guarded.setMode("danger-full-access");
      const mismatch = yield* Effect.exit(guarded.setMode("workspace-write"));
      if (Exit.isSuccess(mismatch)) {
        assert.fail("Expected mid-session permission switch to fail closed");
      }
      const failure = Cause.squash(mismatch.cause);
      assert.instanceOf(failure, EffectAcpErrors.AcpRequestError);
      assert.include(failure.errorMessage, "locks its permission mode");
    }),
  );
});

describe("dsh model catalog codec and selection", () => {
  const sampleConfigOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: JSON.stringify(["synthetic-provider", "model-alpha"]),
      options: [
        {
          groupId: "synthetic-provider",
          name: "Synthetic Provider",
          options: [
            { value: JSON.stringify(["synthetic-provider", "model-alpha"]), name: "Model Alpha" },
            { value: JSON.stringify(["synthetic-provider", "model-beta"]), name: "Model Beta" },
          ],
        },
        {
          groupId: "alt-gateway",
          name: "Alt Gateway",
          options: [{ value: JSON.stringify(["alt-gateway", "model-gamma"]), name: "Model Gamma" }],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "",
      options: [
        { value: "", name: "Provider default" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];

  it("extracts grouped models, subProviders, and reasoning effort descriptors", () => {
    const catalog = extractDshCatalogFromConfigOptions(sampleConfigOptions);
    assert.equal(catalog.currentModelSlug, "synthetic-provider/model-alpha");
    assert.deepEqual(
      catalog.subProviders.map((entry) => entry.name),
      ["Synthetic Provider", "Alt Gateway"],
    );
    assert.deepEqual(
      catalog.models.map((model) => ({ slug: model.slug, subProvider: model.subProvider })),
      [
        { slug: "synthetic-provider/model-alpha", subProvider: "Synthetic Provider" },
        { slug: "synthetic-provider/model-beta", subProvider: "Synthetic Provider" },
        { slug: "alt-gateway/model-gamma", subProvider: "Alt Gateway" },
      ],
    );
    const effortOption = catalog.models[0]?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.id === "reasoning_effort",
    );
    assert.isDefined(effortOption);
    assert.equal(effortOption?.type, "select");
    if (effortOption?.type === "select") {
      assert.equal(effortOption.options[0]?.id, ACP_EMPTY_OPTION_VALUE);
    }
  });

  it("maps readable provider/model slugs back to opaque ACP JSON tuples", () => {
    const advertised = [
      JSON.stringify(["synthetic-provider", "model-alpha"]),
      JSON.stringify(["alt-gateway", "model-gamma"]),
    ];
    assert.deepEqual(parseDshAcpModelValue(advertised[0]!), {
      provider: "synthetic-provider",
      model: "model-alpha",
      slug: "synthetic-provider/model-alpha",
    });
    assert.equal(toDshAcpModelValue("alt-gateway/model-gamma", advertised), advertised[1]);
    assert.equal(toDshAcpModelValue("model-gamma", advertised), advertised[1]);
    assert.equal(
      toDshAcpModelValue("custom-route/org/custom-model", advertised),
      JSON.stringify(["custom-route", "org/custom-model"]),
    );
  });

  it.effect("keeps session default for sentinel slug and sets JSON tuple for named models", () =>
    Effect.gen(function* () {
      const writes: Array<{ id: string; value: string }> = [];
      const runtime = {
        getConfigOptions: Effect.succeed(sampleConfigOptions),
        setConfigOption: (id: string, value: string) =>
          Effect.sync(() => {
            writes.push({ id, value });
            return sampleConfigOptions;
          }),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];

      const instanceId = ProviderInstanceId.make("dsh");
      yield* applyDshModelSelection(runtime, { instanceId, model: DSH_DEFAULT_MODEL_SLUG });
      assert.deepEqual(writes, []);

      yield* applyDshModelSelection(runtime, { instanceId, model: "alt-gateway/model-gamma" });
      assert.deepEqual(writes, [
        { id: "model", value: JSON.stringify(["alt-gateway", "model-gamma"]) },
      ]);
    }),
  );
});

describe("dsh Node version gate and usage limit failures", () => {
  it("enforces Node >= 24.9.0", () => {
    assert.equal(parseNodeVersion("v24.9.0\n"), "24.9.0");
    assert.isFalse(isDshNodeVersionSupported("24.8.9"));
    assert.isTrue(isDshNodeVersionSupported("24.9.0"));
    assert.isTrue(isDshNodeVersionSupported("26.13.1"));
  });

  it("classifies quota and rate-limit ACP errors as usage_limit", () => {
    const quota = dshPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32000,
        errorMessage: "ACCOUNT_QUOTA: balance exhausted",
      }),
    );
    assert.equal(quota.class, "usage_limit");

    const generic = dshPromptFailure(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "upstream connection reset",
      }),
    );
    assert.equal(generic.class, "provider_error");
  });

  it.effect("propagates runtime policy GH_TOKEN to the spawned dsh subprocess", () =>
    Effect.gen(function* () {
      const spawnedEnvs: Array<Record<string, string | Redacted.Redacted<string> | undefined>> = [];
      const capturingSpawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          spawnedEnvs.push({ ...command.options.env });
        }
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "captured",
          }),
        );
      });
      const instanceId = ProviderInstanceId.make("dsh");
      const adapter = yield* makeDshAdapterV2({
        instanceId,
        settings: decodeDshSettings({}),
        environment: { PATH: "/usr/bin" },
        selfInvocation: yield* resolveSelfInvocation(),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner));

      yield* Effect.scoped(
        adapter.openSession({
          providerSessionId: ProviderSessionId.make("dsh-gh-token-session"),
          threadId: ThreadId.make("dsh-gh-token-thread"),
          modelSelection: { instanceId, model: DSH_DEFAULT_MODEL_SLUG },
          runtimePolicy: ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: "/work",
            environment: { GH_TOKEN: Redacted.make("ghp_dsh_work") },
          }),
        }),
      ).pipe(Effect.ignore);

      assert.isAtLeast(spawnedEnvs.length, 1);
      assert.equal(spawnedEnvs[0]?.GH_TOKEN, "ghp_dsh_work");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          IdAllocator.layer,
          McpProviderSessions.layer,
          SecureRandom.layerWebCrypto,
          TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
  );
});
