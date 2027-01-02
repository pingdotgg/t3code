import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { AntigravitySettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  buildAntigravityModelsFromSession,
  makeAntigravityProvider,
  type RememberedRuntimeModes,
} from "./AntigravityProvider.ts";
import { mergeProviderSnapshot } from "./ProviderRegistry.ts";

const decodeSettings = Schema.decodeSync(AntigravitySettings);
const instanceId = ProviderInstanceId.make("antigravity-test");
const driver = ProviderDriverKind.make("antigravity");

const initializeResult = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    sessionCapabilities: { list: {}, resume: {} },
  },
  authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
  agentInfo: {
    name: "antigravity-acp",
    title: "Google Antigravity",
    version: "1.5.12",
  },
} satisfies EffectAcpSchema.InitializeResponse;

const modelOptions = [
  { value: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { value: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
  { value: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
  { value: "gemini-3.7-flash-high", name: "Gemini 3.7 Flash (High)" },
  { value: "gemini-3.7-flash-medium", name: "Gemini 3.7 Flash (Medium)" },
  { value: "gemini-3.7-flash-low", name: "Gemini 3.7 Flash (Low)" },
  { value: "gemini-3.6-flash-high", name: "Gemini 3.6 Flash (High)" },
  { value: "gemini-3.6-flash-medium", name: "Gemini 3.6 Flash (Medium)" },
  { value: "gemini-3.6-flash-low", name: "Gemini 3.6 Flash (Low)" },
  { value: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
  { value: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro (Low)" },
];

const modelConfig = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "gemini-3.7-flash-high",
  options: modelOptions,
} satisfies EffectAcpSchema.SessionConfigOption;

const sessionSetupResult = {
  sessionId: "session-1",
  models: {
    currentModelId: "gemini-3.7-flash-high",
    availableModels: modelOptions.map((option) => ({ modelId: option.value, name: option.name })),
  },
  configOptions: [
    modelConfig,
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "yolo", name: "YOLO" },
      ],
    },
  ],
} satisfies EffectAcpSchema.NewSessionResponse;

const started = {
  sessionId: "session-1",
  initializeResult,
  sessionSetupResult,
  modelConfigId: "model",
} satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult;

const commands = [
  { name: "plan", description: "Create a plan", input: { type: "text", hint: "What to plan" } },
  { name: "logout", description: "Sign out of Google" },
] satisfies ReadonlyArray<EffectAcpSchema.AvailableCommand>;

const expectedCommands = [
  { name: "plan", description: "Create a plan", input: { hint: "What to plan" } },
  { name: "logout", description: "Sign out of Google" },
];

const makeBackgroundPolicyLayer = (runBackgroundWork: boolean) =>
  runBackgroundWork
    ? Layer.effect(
        BackgroundPolicy.BackgroundPolicy,
        Effect.gen(function* () {
          const policy = yield* BackgroundPolicy.make();
          return BackgroundPolicy.BackgroundPolicy.of({
            ...policy,
            shouldRunScopeWork: () => Effect.succeed(true),
          });
        }),
      ).pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      )
    : BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      );

const makeLayerTest = (runBackgroundWork: boolean) =>
  ProviderHostLive.layer.pipe(
    Layer.provideMerge(makeBackgroundPolicyLayer(runBackgroundWork)),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-provider-test-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
const layerTest = makeLayerTest(false);

type ProbeError = EffectAcpErrors.AcpError | ProviderSetupError;

const startedWithModes = (ids: ReadonlyArray<string>) => ({
  ...started,
  sessionSetupResult: {
    ...sessionSetupResult,
    modes: {
      currentModeId: "default",
      availableModes: ids.map((id) => ({ id, name: id })),
    },
  },
});

const makeHarness = Effect.fn("makeAntigravityProviderHarness")(function* (
  options: {
    readonly auth?: { readonly type: string; readonly label: string };
    readonly enabled?: boolean;
    readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
    readonly readAccountEmail?: Effect.Effect<string | undefined>;
    readonly usageAccess?: Effect.Effect<boolean>;
    readonly clearUsage?: Effect.Effect<void>;
    readonly rememberedRuntimeModes?: RememberedRuntimeModes;
    readonly rememberedMetadata?: ServerProvider;
    readonly runtimeModesWriteAvailable?: Effect.Effect<boolean>;
  } = {},
) {
  const savedRuntimeModes = yield* Ref.make<ReadonlyArray<RememberedRuntimeModes>>([]);
  const initialProbe = yield* Deferred.make<EffectAcpSchema.InitializeResponse, ProbeError>();
  const probeCalls = yield* Ref.make(0);
  const safetyCalls = yield* Ref.make(0);
  const probe = yield* Ref.make<Effect.Effect<EffectAcpSchema.InitializeResponse, ProbeError>>(
    Deferred.await(initialProbe),
  );
  const provider = yield* makeAntigravityProvider(
    decodeSettings({ enabled: options.enabled ?? true, customModels: ["do-not-seed-me"] }),
    {
      stampIdentity: (snapshot) => Effect.succeed({ ...snapshot, instanceId, driver }),
      ...(options.auth ? { auth: options.auth } : {}),
      ...(options.probeUsage ? { probeUsage: options.probeUsage } : {}),
      ...(options.readAccountEmail ? { readAccountEmail: options.readAccountEmail } : {}),
      usageAccess: options.usageAccess ?? Effect.succeed(true),
      ...(options.clearUsage ? { clearUsage: options.clearUsage } : {}),
      ...(options.rememberedRuntimeModes
        ? { rememberedRuntimeModes: options.rememberedRuntimeModes }
        : {}),
      ...(options.rememberedMetadata ? { rememberedMetadata: options.rememberedMetadata } : {}),
      rememberRuntimeModes: (modes) =>
        (options.runtimeModesWriteAvailable ?? Effect.succeed(true)).pipe(
          Effect.tap((available) =>
            available ? Ref.update(savedRuntimeModes, (saved) => [...saved, modes]) : Effect.void,
          ),
        ),
      probe: Ref.update(probeCalls, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(probe)),
        Effect.flatten,
      ),
      supportsTextGeneration: Ref.update(safetyCalls, (count) => count + 1).pipe(Effect.as(true)),
    },
  );
  const initialUpdate = yield* Stream.toPull(
    provider.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.installed || snapshot.status === "error"),
    ),
  );
  const initialize = Deferred.succeed(initialProbe, initializeResult).pipe(
    Effect.andThen(initialUpdate),
    Effect.asVoid,
  );
  // Subscribe before the trigger; yield the returned pull to await the publish.
  const nextPublish = (predicate: (snapshot: ServerProvider) => boolean) =>
    Stream.toPull(provider.snapshot.streamChanges.pipe(Stream.filter(predicate))).pipe(
      Effect.map((pull) => pull.pipe(Effect.map((snapshots) => snapshots[0]))),
    );
  return {
    provider,
    probe,
    probeCalls,
    safetyCalls,
    initialize,
    nextPublish,
    savedRuntimeModes,
  };
});

describe("Antigravity model catalog", () => {
  it("flattens native option groups without combining distinct model IDs", () => {
    const models = buildAntigravityModelsFromSession({
      configOptions: [
        {
          ...modelConfig,
          currentValue: "gemini-pro-agent",
          options: [
            { groupId: "Flash", name: "Flash", options: [modelOptions[3]!, modelOptions[4]!] },
            { groupId: "Pro", name: "Pro", options: [modelOptions[9]!, modelOptions[3]!] },
          ],
        },
      ],
    });
    expect(models.map((model) => model.slug)).toEqual([
      "gemini-3.7-flash-high",
      "gemini-3.7-flash-medium",
      "gemini-pro-agent",
    ]);
    expect(models.find((model) => model.isDefault)?.slug).toBe("gemini-pro-agent");
    expect(models.find((model) => model.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))?.slug).toBe(
      "gemini-pro-agent",
    );
  });

  it("offers each model only the thinking levels it reported when selected", () => {
    const thinking = (currentValue: string) =>
      ({
        id: "thinking_level",
        name: "Thinking Level",
        category: "thought_level",
        type: "select",
        currentValue,
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      }) satisfies EffectAcpSchema.SessionConfigOption;
    const models = buildAntigravityModelsFromSession(
      {
        configOptions: [
          {
            ...modelConfig,
            currentValue: "gemini",
            options: [
              { value: "gemini", name: "Gemini" },
              { value: "claude", name: "Claude" },
              { value: "plain", name: "Plain" },
              { value: "unseen", name: "Unseen" },
            ],
          },
          thinking("high"),
        ],
      },
      new Map([
        ["claude", thinking("low")],
        ["plain", null],
      ]),
    );
    const thinkingOf = (slug: string) =>
      models.find((model) => model.slug === slug)?.capabilities?.optionDescriptors?.[0];

    expect(thinkingOf("gemini")).toMatchObject({ id: "thinking_level", currentValue: "high" });
    expect(thinkingOf("claude")).toMatchObject({ id: "thinking_level", currentValue: "low" });
    expect(thinkingOf("plain")).toBeUndefined();
    expect(thinkingOf("unseen")).toBeUndefined();
  });
});

it.layer(layerTest)("Antigravity provider snapshots", (it) => {
  it.effect("does not probe or run helper safety checks while disabled", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ enabled: false });
      const snapshot = yield* harness.provider.snapshot.refresh;
      expect(snapshot).toMatchObject({
        enabled: false,
        installed: false,
        status: "disabled",
        auth: { status: "unknown" },
        models: [],
        setup: { canAuthenticate: true, canInstall: true },
        showInteractionModeToggle: false,
        supportsConversationRollback: true,
        supportsTextGeneration: false,
      });
      expect(yield* Ref.get(harness.probeCalls)).toBe(0);
      expect(yield* Ref.get(harness.safetyCalls)).toBe(0);
    }),
  );

  it.effect("treats initialize as installation proof, not account or model discovery", () =>
    Effect.gen(function* () {
      for (const auth of [
        { type: "oauth-personal", label: "Google account" },
        { type: "gemini-api-key", label: "Gemini API key" },
      ]) {
        const harness = yield* makeHarness({ auth });
        expect(yield* harness.provider.snapshot.getSnapshot).toMatchObject({
          installed: false,
          status: "warning",
          auth: { status: "unknown" },
          models: [],
        });
        yield* harness.initialize;
        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot).toMatchObject({
          installed: true,
          status: "warning",
          version: "1.5.12",
          auth: { status: "unknown", type: auth.type },
          message:
            auth.type === "gemini-api-key"
              ? `Antigravity is installed. Connect with ${auth.label} to load models.`
              : "Antigravity is installed. Google account access is not checked yet.",
          models: [],
        });
        expect(yield* Ref.get(harness.probeCalls)).toBe(1);
      }
    }),
  );

  it.effect("retains Antigravity Auto across incomplete sessions until the account changes", () =>
    Effect.gen(function* () {
      const email = yield* Ref.make<string | undefined>("first@example.com");
      const harness = yield* makeHarness({ readAccountEmail: Ref.get(email) });
      yield* harness.initialize;
      const supportedModes = harness.provider.snapshot.getSnapshot.pipe(
        Effect.map((snapshot) => snapshot.supportedRuntimeModes),
      );
      const withoutAuto = ["approval-required", "auto-accept-edits", "full-access"];
      const withAuto: ReadonlyArray<RuntimeMode> = [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ];
      const startedWithAuto = startedWithModes(["default", "accept-edits", "auto", "plan"]);
      const degraded = startedWithModes(["default", "accept-edits", "plan"]);
      expect(yield* supportedModes).toEqual(withoutAuto);
      yield* harness.provider.onSessionStarted(startedWithAuto);
      expect(yield* supportedModes).toEqual(withAuto);
      yield* harness.provider.onSessionStarted(degraded);
      expect(yield* supportedModes).toEqual(withAuto);
      yield* Ref.set(email, undefined);
      expect((yield* harness.provider.snapshot.refresh).supportedRuntimeModes).toEqual(withAuto);
      yield* harness.provider.onSessionStarted(started);
      expect(yield* supportedModes).toEqual(withAuto);
      yield* Ref.set(email, "second@example.com");
      expect(yield* harness.provider.snapshot.refresh).toMatchObject({
        auth: { email: "second@example.com" },
        supportedRuntimeModes: withoutAuto,
      });
      expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)).toEqual({
        modes: withoutAuto,
        accountEmail: undefined,
      });
      yield* Ref.set(email, undefined);
      expect((yield* harness.provider.snapshot.refresh).auth.email).toBeUndefined();
      yield* harness.provider.observeSessionStart(Effect.succeed(degraded));
      expect(yield* supportedModes).toEqual(withoutAuto);
      yield* Ref.set(email, "second@example.com");
      yield* harness.provider.onSessionStarted(startedWithAuto);
      yield* harness.provider.onSignedIn;
      expect(yield* supportedModes).toEqual(withoutAuto);
      yield* harness.provider.onSessionStarted(startedWithAuto);
      yield* harness.provider.onSignedOut;
      expect(yield* supportedModes).toEqual(withoutAuto);
      expect((yield* Ref.get(harness.savedRuntimeModes)).map((saved) => saved.modes)).toEqual([
        withAuto,
        withoutAuto,
        withAuto,
        withoutAuto,
        withAuto,
        withoutAuto,
      ]);

      // A restart keeps Auto when the saved owner matches the account it finds.
      for (const { confirmedBy, expected } of [
        { confirmedBy: ["first@example.com"], expected: withoutAuto },
        { confirmedBy: ["first@example.com", "second@example.com"], expected: withAuto },
      ]) {
        const previousRun = yield* makeHarness({ readAccountEmail: Ref.get(email) });
        yield* previousRun.initialize;
        for (const account of confirmedBy) {
          yield* Ref.set(email, account);
          yield* previousRun.provider.onSessionStarted(startedWithAuto);
        }
        const saved = (yield* Ref.get(previousRun.savedRuntimeModes)).at(-1)!;
        yield* Ref.set(email, "second@example.com");
        const restarted = yield* makeHarness({
          rememberedRuntimeModes: saved,
          readAccountEmail: Ref.get(email),
        });
        yield* restarted.initialize;
        expect(yield* restarted.provider.snapshot.getSnapshot).toMatchObject({
          auth: { email: "second@example.com" },
          supportedRuntimeModes: expected,
        });
        yield* Ref.set(email, undefined);
        yield* restarted.provider.onSessionStarted(degraded);
        expect((yield* restarted.provider.snapshot.getSnapshot).supportedRuntimeModes).toEqual(
          expected,
        );
        expect((yield* Ref.get(restarted.savedRuntimeModes)).map(({ modes }) => modes)).toEqual(
          expected === withoutAuto ? [withoutAuto] : [],
        );
      }

      yield* Ref.set(email, "first@example.com");
      const legacy = yield* makeHarness({
        rememberedRuntimeModes: { modes: withAuto },
        readAccountEmail: Ref.get(email),
      });
      yield* legacy.initialize;
      yield* Ref.set(email, undefined);
      expect((yield* legacy.provider.snapshot.refresh).supportedRuntimeModes).toEqual(withAuto);
      yield* Ref.set(email, "second@example.com");
      expect((yield* legacy.provider.snapshot.refresh).supportedRuntimeModes).toEqual(withoutAuto);
      yield* legacy.provider.onSessionStarted(degraded);
      expect((yield* legacy.provider.snapshot.getSnapshot).supportedRuntimeModes).toEqual(
        withoutAuto,
      );
      const saved = (yield* Ref.get(legacy.savedRuntimeModes)).at(-1)!;
      expect(saved.modes).toEqual(withoutAuto);
    }),
  );

  it.effect("retries a failed permission-mode write during the next session", () =>
    Effect.gen(function* () {
      const available = yield* Ref.make(false);
      const harness = yield* makeHarness({
        rememberedRuntimeModes: {
          modes: ["approval-required", "auto"],
          accountEmail: "first@example.com",
        },
        runtimeModesWriteAvailable: Ref.get(available),
      });
      yield* harness.initialize;
      yield* harness.provider.onSignedOut;
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([]);

      yield* Ref.set(available, true);
      yield* harness.provider.onSessionStarted(started);
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([
        {
          modes: ["approval-required", "auto-accept-edits", "full-access"],
          accountEmail: undefined,
        },
      ]);
    }),
  );

  it.effect.each([
    { source: "health", saved: "owned" },
    { source: "quota", saved: "owned" },
    { source: "health", saved: "legacy" },
    { source: "quota", saved: "legacy" },
    { source: "health", saved: "none" },
    { source: "quota", saved: "none" },
    { source: "session", saved: "owned" },
  ])(
    "keeps the Auto reset from a $source account switch through an unreadable account (saved Auto: $saved)",
    ({ source, saved }) =>
      Effect.gen(function* () {
        const email = yield* Ref.make<string | undefined>("first@example.com");
        const limits = { checkedAt: "2026-10-09T12:00:00.000Z", windows: [] };
        const usage = yield* Deferred.make<ServerProviderUsageLimits & { cliEmail: string }>();
        const withAuto = startedWithModes(["default", "auto"]);
        const harness = yield* makeHarness({
          ...(saved === "none"
            ? {}
            : {
                rememberedRuntimeModes: {
                  modes: ["approval-required", "auto"],
                  accountEmail: saved === "owned" ? "first@example.com" : undefined,
                },
              }),
          readAccountEmail: Ref.get(email),
          ...(source === "quota" ? { probeUsage: Deferred.await(usage) } : {}),
        });
        yield* harness.initialize;
        const starting = yield* Deferred.make<void>();
        const handshake = yield* Deferred.make<AcpSessionRuntime.AcpSessionRuntimeStartResult>();
        const session = yield* harness.provider
          .observeSessionStart(
            Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(handshake))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(starting);

        if (source !== "quota") {
          yield* Ref.set(email, "second@example.com");
          if (source === "session") {
            yield* harness.provider.onSessionStarted(startedWithModes(["default"]));
          } else {
            yield* harness.provider.snapshot.refresh;
          }
          expect((yield* harness.provider.snapshot.getSnapshot).auth.email).toBe(
            "second@example.com",
          );
          yield* Ref.set(email, undefined);
          expect((yield* harness.provider.snapshot.refresh).auth.email).toBeUndefined();
        } else {
          const quotaPublished = yield* harness.nextPublish(
            (snapshot) => snapshot.usageLimits?.checkedAt === limits.checkedAt,
          );
          yield* Ref.set(email, undefined);
          yield* Deferred.succeed(usage, { ...limits, cliEmail: "second@example.com" });
          yield* quotaPublished;
        }
        expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
          "auto",
        );
        yield* Deferred.succeed(handshake, withAuto);
        yield* Fiber.join(session);
        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot.supportedRuntimeModes).not.toContain("auto");
        expect(snapshot.models.length).toBeGreaterThan(0);
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)).toEqual(
          saved === "none"
            ? undefined
            : {
                modes: ["approval-required", "auto-accept-edits", "full-access"],
                accountEmail: undefined,
              },
        );
      }),
  );

  it.effect.each([false, true])(
    "rejects an older Auto observation after an account switch and revocation (saved Auto: %s)",
    (saved) =>
      Effect.gen(function* () {
        const email = yield* Ref.make<Effect.Effect<string>>(Effect.succeed("first@example.com"));
        const allowed = yield* Ref.make(true);
        const harness = yield* makeHarness({
          readAccountEmail: Effect.flatten(Ref.get(email)),
          usageAccess: Ref.get(allowed),
          probeUsage: Effect.succeed({ checkedAt: "2026-10-09T12:00:00.000Z", windows: [] }),
        });
        yield* harness.initialize;
        const withAuto = startedWithModes(["default", "auto"]);
        if (saved) yield* harness.provider.onSessionStarted(withAuto);
        const finalReadStarted = yield* Deferred.make<void>();
        const finalRead = yield* Deferred.make<string>();
        const session = yield* harness.provider
          .observeSessionStart(
            Ref.set(
              email,
              Deferred.succeed(finalReadStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finalRead)),
              ),
            ).pipe(
              Effect.as({
                ...withAuto,
                sessionSetupResult: {
                  ...withAuto.sessionSetupResult,
                  configOptions: [{ ...modelConfig, currentValue: "gemini-3.8-flash-high" }],
                },
              }),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(finalReadStarted);
        yield* Ref.set(email, Effect.succeed("second@example.com"));
        expect((yield* harness.provider.snapshot.refresh).auth.email).toBe("second@example.com");

        yield* Ref.set(allowed, false);
        yield* harness.provider.snapshot.refreshUsage!({ fresh: true });
        expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
          "auto",
        );
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.modes ?? []).not.toContain(
          "auto",
        );

        yield* Deferred.succeed(finalRead, "first@example.com");
        yield* Fiber.join(session);
        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot.supportedRuntimeModes).not.toContain("auto");
        expect(snapshot.models.find((model) => model.isDefault)?.slug).toBe(
          "gemini-3.8-flash-high",
        );
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.modes ?? []).not.toContain(
          "auto",
        );
      }),
  );

  it.effect("retries a failed permission-mode write while usage access is denied", () =>
    Effect.gen(function* () {
      const allowed = yield* Ref.make(true);
      const available = yield* Ref.make(false);
      const modes = ["approval-required", "auto"] as const;
      const accountEmail = "first@example.com";
      const harness = yield* makeHarness({
        rememberedRuntimeModes: { modes, accountEmail },
        readAccountEmail: Effect.succeed(accountEmail),
        usageAccess: Ref.get(allowed),
        probeUsage: Effect.succeed({ checkedAt: "2026-10-09T12:00:00.000Z", windows: [] }),
        runtimeModesWriteAvailable: Ref.get(available),
      });
      yield* harness.initialize;

      yield* Ref.set(allowed, false);
      yield* harness.provider.snapshot.refreshUsage!({ fresh: true });
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([]);

      yield* Ref.set(available, true);
      yield* harness.provider.snapshot.refreshUsage!({ fresh: true });
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([
        { modes, accountEmail: undefined },
      ]);
    }),
  );

  it.effect.each([false, true])("rejects pre-revocation Auto (saved Auto: %s)", (savedAuto) =>
    Effect.gen(function* () {
      const email = "first@example.com";
      const allowed = yield* Ref.make(true);
      const usage = yield* Deferred.make<ServerProviderUsageLimits & { cliEmail: string }>();
      const harness = yield* makeHarness({
        readAccountEmail: Effect.succeed(email),
        usageAccess: Ref.get(allowed),
        probeUsage: Deferred.await(usage),
        ...(savedAuto
          ? {
              rememberedRuntimeModes: {
                modes: ["approval-required", "auto"],
                accountEmail: email,
              },
            }
          : {}),
      });
      yield* harness.initialize;
      const starting = yield* Deferred.make<void>();
      const handshake = yield* Deferred.make<AcpSessionRuntime.AcpSessionRuntimeStartResult>();
      const session = yield* harness.provider
        .observeSessionStart(
          Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(handshake))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(starting);

      const refreshUsage = harness.provider.snapshot.refreshUsage!;
      yield* Ref.set(allowed, false);
      yield* refreshUsage({ fresh: true });
      const grantPublished = yield* harness.nextPublish(
        (snapshot) => !!snapshot.usageLimits && !snapshot.usageLimits.needsUsageAccess,
      );
      yield* Ref.set(allowed, true);
      yield* Deferred.succeed(usage, {
        cliEmail: email,
        checkedAt: "2026-10-09T12:00:00.000Z",
        windows: [],
      });
      yield* refreshUsage({ fresh: true });
      expect((yield* grantPublished)?.auth.email).toBe(email);

      const withAuto = startedWithModes(["default", "auto"]);
      yield* Deferred.succeed(handshake, withAuto);
      yield* Fiber.join(session);
      expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
        "auto",
      );
      yield* harness.provider.observeSessionStart(Effect.succeed(withAuto));
      expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).toContain(
        "auto",
      );
    }),
  );

  it.effect.each([true, false])("rejects switched Auto (pre-start read: %s)", (readable) =>
    Effect.gen(function* () {
      const email = yield* Ref.make<string | undefined>("first@example.com");
      const harness = yield* makeHarness({ readAccountEmail: Ref.get(email) });
      yield* harness.initialize;
      if (!readable) yield* Ref.set(email, undefined);

      yield* harness.provider.observeSessionStart(
        Ref.set(email, "second@example.com").pipe(Effect.as(startedWithModes(["default", "auto"]))),
      );
      expect(yield* harness.provider.snapshot.getSnapshot).toMatchObject({
        auth: { email: "second@example.com" },
        supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
      });
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([]);
    }),
  );

  it.effect.each([false, true])(
    "clears switched Auto after a failed final read (offered Auto: %s)",
    (offeredAuto) =>
      Effect.gen(function* () {
        const email = yield* Ref.make<string | undefined>("first@example.com");
        const harness = yield* makeHarness({ readAccountEmail: Ref.get(email) });
        yield* harness.initialize;
        yield* harness.provider.onSessionStarted(startedWithModes(["default", "auto"]));
        yield* Ref.set(email, undefined);
        expect((yield* harness.provider.snapshot.refresh).auth.email).toBeUndefined();
        yield* Ref.set(email, "second@example.com");

        yield* harness.provider.observeSessionStart(
          Ref.set(email, undefined).pipe(
            Effect.as(startedWithModes(offeredAuto ? ["default", "auto"] : ["default"])),
          ),
        );
        expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
          "auto",
        );
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.modes).not.toContain("auto");
      }),
  );

  it.effect.each(["startup", "account read"] as const)(
    "does not restore Auto when sign-in changes during %s",
    (step) =>
      Effect.gen(function* () {
        const accountEmail = yield* Ref.make<Effect.Effect<string | undefined>>(
          Effect.succeed("first@example.com"),
        );
        const harness = yield* makeHarness({
          readAccountEmail: Effect.flatten(Ref.get(accountEmail)),
        });
        yield* harness.initialize;
        const withAuto = startedWithModes(["default", "auto"]);
        yield* harness.provider.onSessionStarted(withAuto);

        const reachedStep = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const pause = Deferred.succeed(reachedStep, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );
        const start = (
          step === "startup"
            ? pause
            : Ref.set(accountEmail, pause.pipe(Effect.as("first@example.com")))
        ).pipe(Effect.as(withAuto));
        const session = yield* harness.provider.observeSessionStart(start).pipe(Effect.forkChild);
        yield* Deferred.await(reachedStep);
        yield* Ref.set(accountEmail, Effect.succeed("second@example.com"));
        yield* harness.provider.onSignedIn;
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(session);

        expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
          "auto",
        );
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.modes).not.toContain("auto");
      }),
  );

  it.effect("skips account refresh when sign-out overtakes a session clearing usage", () =>
    Effect.gen(function* () {
      const email = yield* Ref.make("first@example.com");
      const nextClear = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const clearStarted = yield* Deferred.make<void>();
      const finishClear = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        readAccountEmail: Ref.get(email),
        clearUsage: Effect.flatten(Ref.getAndSet(nextClear, Effect.void)),
      });
      yield* harness.initialize;
      yield* Ref.set(email, "second@example.com");
      yield* Ref.set(
        nextClear,
        Deferred.succeed(clearStarted, undefined).pipe(Effect.andThen(Deferred.await(finishClear))),
      );
      const session = yield* harness.provider
        .onSessionStarted(startedWithModes(["default", "auto"]))
        .pipe(Effect.forkChild);
      yield* Deferred.await(clearStarted);
      yield* harness.provider.onSignedOut;
      yield* TestClock.adjust(0);
      const probes = yield* Ref.get(harness.probeCalls);

      yield* Deferred.succeed(finishClear, undefined);
      yield* Fiber.join(session);
      yield* TestClock.adjust(0);

      expect(yield* Ref.get(harness.probeCalls)).toBe(probes);
      expect((yield* harness.provider.snapshot.getSnapshot).auth.status).toBe("unauthenticated");
    }),
  );

  it.effect.each(["onSignedIn", "onSignedOut"] as const)(
    "%s clears published usage before the permission cache finishes writing",
    (transition) =>
      Effect.gen(function* () {
        const writeStarted = yield* Deferred.make<void>();
        const finishWrite = yield* Deferred.make<void>();
        const limits = {
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [
            { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 10 },
          ],
        } satisfies ServerProviderUsageLimits;
        const harness = yield* makeHarness({
          rememberedRuntimeModes: {
            modes: ["approval-required", "auto"],
            accountEmail: "first@example.com",
          },
          readAccountEmail: Effect.succeed("first@example.com"),
          probeUsage: Effect.succeed(limits),
          runtimeModesWriteAvailable: Deferred.succeed(writeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishWrite)),
            Effect.as(true),
          ),
        });
        const previous = yield* harness.nextPublish(
          (snapshot) => !!snapshot.usageLimits?.windows.length,
        );
        yield* harness.initialize;
        expect((yield* previous)?.usageLimits).toEqual(limits);

        const cleared = yield* harness.nextPublish(
          (snapshot) =>
            snapshot.usageLimits === undefined &&
            (transition === "onSignedIn" || snapshot.auth.status === "unauthenticated"),
        );
        const published = yield* cleared.pipe(Effect.forkChild({ startImmediately: true }));
        const changeAccount = yield* harness.provider[transition].pipe(Effect.forkChild);
        yield* Deferred.await(writeStarted);
        yield* TestClock.adjust(0);
        expect(published.pollUnsafe()).toBeDefined();
        expect((yield* Fiber.join(published))?.supportedRuntimeModes).not.toContain("auto");
        yield* Deferred.succeed(finishWrite, undefined);
        yield* Fiber.join(changeAccount);
      }),
  );

  it.effect.each([
    { initial: "first@example.com", account: "first@example.com", expectedAuto: true },
    { initial: "first@example.com", account: "second@example.com", expectedAuto: false },
    { initial: undefined, account: "second@example.com", expectedAuto: false },
  ])(
    "checks Auto when a quota read changes the address from $initial to $account during startup",
    ({ initial, account, expectedAuto }) =>
      Effect.gen(function* () {
        const email = yield* Ref.make(initial);
        const usage = yield* Deferred.make<ServerProviderUsageLimits & { cliEmail: string }>();
        const harness = yield* makeHarness({
          probeUsage: Deferred.await(usage),
          readAccountEmail: Ref.get(email),
        });
        const quotaPublished = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
        yield* harness.initialize;

        const starting = yield* Deferred.make<void>();
        const result = yield* Deferred.make<AcpSessionRuntime.AcpSessionRuntimeStartResult>();
        const session = yield* harness.provider
          .observeSessionStart(
            Deferred.succeed(starting, undefined).pipe(Effect.andThen(Deferred.await(result))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(starting);
        yield* Ref.set(email, account);
        yield* Deferred.succeed(usage, {
          cliEmail: account,
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [],
        });
        expect((yield* quotaPublished)?.auth.email).toBe(account);
        yield* Deferred.succeed(result, startedWithModes(["default", "auto"]));
        yield* Fiber.join(session);

        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot.supportedRuntimeModes?.includes("auto")).toBe(expectedAuto);
      }),
  );

  it.effect.each([
    { initial: undefined, read: "person@example.com", expectedAuto: true },
    { initial: undefined, read: undefined, expectedAuto: false },
    { initial: undefined, read: "other@example.com", expectedAuto: false },
    { initial: "first@example.com", read: "person@example.com", expectedAuto: true },
    {
      initial: "first@example.com",
      read: "person@example.com",
      expectedAuto: true,
      savedAuto: true,
    },
    {
      initial: "first@example.com",
      read: "person@example.com",
      expectedAuto: true,
      skipRefresh: true,
    },
  ])(
    "checks Auto from $initial with a final read of $read and skipRefresh=$skipRefresh, savedAuto=$savedAuto",
    ({ initial, read, expectedAuto, skipRefresh, savedAuto }) =>
      Effect.gen(function* () {
        const email = yield* Ref.make(initial);
        const clears = yield* Ref.make(0);
        const harness = yield* makeHarness({
          readAccountEmail: Ref.get(email),
          clearUsage: Ref.update(clears, (count) => count + 1),
          ...(savedAuto
            ? {
                rememberedRuntimeModes: {
                  modes: ["approval-required", "auto"],
                  accountEmail: initial,
                },
              }
            : {}),
        });
        yield* harness.initialize;
        if (initial !== undefined) yield* Ref.set(email, "person@example.com");

        yield* harness.provider.observeSessionStart(
          Effect.gen(function* () {
            yield* Ref.set(email, "person@example.com");
            if (!skipRefresh) yield* harness.provider.snapshot.refresh;
            yield* Ref.set(email, read);
            return startedWithModes(["default", "auto"]);
          }),
        );

        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        expect(snapshot.auth.email).toBe("person@example.com");
        expect(snapshot.supportedRuntimeModes?.includes("auto")).toBe(expectedAuto);
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.accountEmail).toBe(
          expectedAuto ? "person@example.com" : undefined,
        );
        expect(yield* Ref.get(clears)).toBe(initial === undefined ? 0 : 1);
      }),
  );

  it.effect("publishes session metadata and native commands without another health probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const nextReady = yield* Stream.toPull(
        harness.provider.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.auth.status === "authenticated" && snapshot.slashCommands.length > 0,
          ),
        ),
      );
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      const [snapshot] = yield* nextReady;
      expect(snapshot).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", type: "oauth-personal" },
        supportsTextGeneration: true,
      });
      expect(snapshot.models).toEqual(
        buildAntigravityModelsFromSession(sessionSetupResult, undefined, {
          supportsAudioInput: true,
        }),
      );
      expect(snapshot.slashCommands).toEqual(expectedCommands);
      expect((yield* harness.provider.snapshotForCwd("/workspace")).slashCommands).toEqual(
        expectedCommands,
      );
      expect(yield* Ref.get(harness.probeCalls)).toBe(1);
    }),
  );

  it.effect("clears all account metadata on authentication failure", () =>
    Effect.gen(function* () {
      const auth = { type: "gemini-api-key", label: "Gemini API key" };
      const harness = yield* makeHarness({ auth });
      yield* harness.initialize;
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      yield* harness.provider.onAuthRequired;
      expect(yield* harness.provider.snapshot.getSnapshot).toMatchObject({
        installed: true,
        status: "warning",
        auth: { status: "unauthenticated", type: auth.type, label: auth.label },
        message: "Connect with Gemini API key to use Antigravity and load models.",
        models: [],
        slashCommands: [],
        skills: [],
        workspaceSnapshots: [],
        supportsTextGeneration: false,
      });
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      yield* harness.provider.onConfigOptionsUpdated([modelConfig]);
      expect((yield* harness.provider.snapshotForCwd("/workspace")).slashCommands).toEqual([]);
      expect((yield* harness.provider.snapshot.getSnapshot).models).toEqual([]);
      const refreshed = yield* harness.provider.snapshot.refresh;
      expect(refreshed.auth).toEqual({
        status: "unauthenticated",
        type: auth.type,
        label: auth.label,
      });
      expect(refreshed.message).toBe(
        "Connect with Gemini API key to use Antigravity and load models.",
      );
      expect(refreshed.supportsTextGeneration).toBe(false);
    }),
  );

  it.effect("replaces live model choices and accepts an empty catalog", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      const before = yield* harness.provider.snapshot.getSnapshot;
      const configOptions = [
        {
          ...modelConfig,
          currentValue: "gemini-3.8-flash-high",
          options: modelOptions.slice(0, 3),
        },
      ];
      const nextSnapshot = yield* Stream.toPull(
        harness.provider.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.models.length === 3),
        ),
      );
      yield* harness.provider.onConfigOptionsUpdated(configOptions);
      expect((yield* nextSnapshot)[0]).toMatchObject({
        models: buildAntigravityModelsFromSession({ configOptions }).map((model) => ({
          ...model,
          supportsAudioInput: true,
        })),
        auth: before.auth,
        workspaceSnapshots: before.workspaceSnapshots,
        slashCommands: expectedCommands,
      });
      yield* harness.provider.onConfigOptionsUpdated([]);
      expect((yield* harness.provider.snapshot.getSnapshot).models).toEqual([]);
      yield* harness.provider.onSessionStarted({
        ...started,
        initializeResult: { ...initializeResult, agentCapabilities: {} },
      });
      const nextRefresh = yield* harness.nextPublish((snapshot) => snapshot.models.length === 3);
      yield* harness.provider.onConfigOptionsUpdated(configOptions);
      const refreshed = yield* nextRefresh;
      expect(refreshed.models.some((model) => model.supportsAudioInput)).toBe(false);
    }),
  );

  it.effect(
    "does not let live session thinking-level or model changes overwrite catalog defaults",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* harness.initialize;
        const thinking = (
          currentValue: string,
          levels: ReadonlyArray<string> = ["low", "medium", "high", "xhigh"],
        ) =>
          ({
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue,
            options: levels.map((value) => ({ value, name: value })),
          }) satisfies EffectAcpSchema.SessionConfigOption;
        const catalogModels = {
          ...modelConfig,
          currentValue: "neon",
          options: [
            { value: "neon", name: "Neon" },
            { value: "carbon", name: "Carbon" },
          ],
        } satisfies EffectAcpSchema.SessionConfigOption;
        yield* harness.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-fresh",
              configOptions: [catalogModels, thinking("high")],
            },
          },
          "/workspace",
        );

        // A live chat session setting thought_level=xhigh must not pollute the catalog default.
        yield* harness.provider.onConfigOptionsUpdated([catalogModels, thinking("xhigh")]);
        // A live chat session switching to another model with a custom level must neither move
        // isDefault nor overwrite cached thinking defaults for that model.
        const switchedToCarbon = {
          ...catalogModels,
          currentValue: "carbon",
        } satisfies EffectAcpSchema.SessionConfigOption;
        yield* harness.provider.onConfigOptionsUpdated([
          switchedToCarbon,
          thinking("low", ["low", "medium", "high"]),
        ]);

        const snapshot = yield* harness.provider.snapshot.getSnapshot;
        const neon = snapshot.models.find((model) => model.slug === "neon");
        const carbon = snapshot.models.find((model) => model.slug === "carbon");
        expect(neon?.isDefault).toBe(true);
        expect(neon?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(neon?.capabilities?.optionDescriptors?.[0]).toMatchObject({
          id: "thought_level",
          currentValue: "high",
        });
        expect(carbon?.isDefault).toBeUndefined();
        expect(carbon?.capabilities?.optionDescriptors).toEqual([
          {
            id: "thought_level",
            label: "Thinking Level",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "low" },
              { id: "medium", label: "medium" },
              { id: "high", label: "high" },
            ],
          },
        ]);

        // Updating an observed model's choices keeps its recorded default while still offered,
        // and falls back if the agent removes that default.
        yield* harness.provider.onConfigOptionsUpdated([
          catalogModels,
          thinking("max", ["low", "medium", "high", "xhigh", "max"]),
        ]);
        const expanded = (yield* harness.provider.snapshot.getSnapshot).models.find(
          (model) => model.slug === "neon",
        )?.capabilities?.optionDescriptors?.[0];
        expect(expanded).toMatchObject({
          id: "thought_level",
          currentValue: "high",
          options: [
            { id: "low" },
            { id: "medium" },
            { id: "high" },
            { id: "xhigh" },
            { id: "max" },
          ],
        });

        yield* harness.provider.onConfigOptionsUpdated([
          catalogModels,
          thinking("medium", ["low", "medium"]),
        ]);
        const narrowed = (yield* harness.provider.snapshot.getSnapshot).models.find(
          (model) => model.slug === "neon",
        )?.capabilities?.optionDescriptors?.[0];
        expect(narrowed).toMatchObject({
          id: "thought_level",
          currentValue: "medium",
          options: [{ id: "low" }, { id: "medium" }],
        });

        // A catalog probe records each model's default level and keeps the default model intact.
        yield* harness.provider.onConfigOptionsUpdated(
          [switchedToCarbon, thinking("medium", ["low", "medium", "high"])],
          { fromCatalogProbe: true },
        );
        const probed = yield* harness.provider.snapshot.getSnapshot;
        expect(probed.models.find((model) => model.slug === "neon")?.isDefault).toBe(true);
        expect(
          probed.models.find((model) => model.slug === "carbon")?.capabilities
            ?.optionDescriptors?.[0],
        ).toMatchObject({ id: "thought_level", currentValue: "medium" });

        // After a restart, resuming a session on another model at xhigh leaves unobserved
        // models and default identity unset so the registry retains the cached defaults.
        const restarted = yield* makeHarness();
        yield* restarted.initialize;
        yield* restarted.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-resumed",
              configOptions: [switchedToCarbon, thinking("xhigh")],
            },
          },
          "/workspace",
          { resumed: true },
        );
        const merged = mergeProviderSnapshot(
          probed,
          yield* restarted.provider.snapshot.getSnapshot,
        );
        const mergedNeon = merged.models.find((model) => model.slug === "neon");
        const mergedCarbon = merged.models.find((model) => model.slug === "carbon");
        expect(mergedNeon?.isDefault).toBe(true);
        expect(mergedNeon?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(mergedNeon?.capabilities?.optionDescriptors?.[0]).toMatchObject({
          id: "thought_level",
          currentValue: "medium",
        });
        expect(mergedCarbon?.isDefault).toBeUndefined();
        expect(mergedCarbon?.aliases).toBeUndefined();
        expect(mergedCarbon?.capabilities?.optionDescriptors?.[0]).toMatchObject({
          id: "thought_level",
          currentValue: "medium",
        });

        // A later authoritative session start replaces the cached default model.
        yield* restarted.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-fresh-after-restart",
              configOptions: [switchedToCarbon, thinking("low", ["low", "medium", "high"])],
            },
          },
          "/workspace",
        );
        const updatedAfterFresh = mergeProviderSnapshot(
          merged,
          yield* restarted.provider.snapshot.getSnapshot,
        );
        expect(updatedAfterFresh.models.find((model) => model.slug === "neon")?.isDefault).toBe(
          undefined,
        );
        expect(updatedAfterFresh.models.find((model) => model.slug === "carbon")?.isDefault).toBe(
          true,
        );
        expect(
          updatedAfterFresh.models.find((model) => model.slug === "carbon")?.aliases,
        ).toContain(ANTIGRAVITY_DEFAULT_MODEL);

        // After a restart, a new chat starting at another level keeps the saved defaults.
        const remembering = yield* makeHarness({ rememberedMetadata: probed });
        yield* remembering.initialize;
        yield* remembering.provider.onSessionStarted(
          {
            ...started,
            sessionSetupResult: {
              sessionId: "session-new-chat",
              configOptions: [catalogModels, thinking("xhigh")],
            },
          },
          "/workspace",
          { resumed: false },
        );
        expect(
          (yield* remembering.provider.snapshot.getSnapshot).models.map((model) => [
            model.slug,
            model.capabilities?.optionDescriptors?.[0]?.currentValue,
          ]),
        ).toEqual([
          ["neon", "medium"],
          ["carbon", "medium"],
        ]);

        yield* remembering.provider.observeSessionStart(
          Effect.succeed({
            ...started,
            sessionSetupResult: {
              sessionId: "catalog-probe",
              configOptions: [catalogModels, thinking("high")],
            },
          }),
        );
        expect(
          (yield* remembering.provider.snapshot.getSnapshot).models.find(
            (model) => model.slug === "neon",
          )?.capabilities?.optionDescriptors?.[0],
        ).toMatchObject({ id: "thought_level", currentValue: "high" });
      }),
  );

  it.effect("retains known account metadata when a local health check fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      yield* Ref.set(
        harness.probe,
        Effect.fail(EffectAcpErrors.AcpRequestError.internalError("probe failed")),
      );
      const snapshot = yield* harness.provider.snapshot.refresh;
      expect(snapshot).toMatchObject({
        installed: true,
        status: "error",
        auth: { status: "authenticated" },
      });
      expect(snapshot.models).toEqual(
        buildAntigravityModelsFromSession(sessionSetupResult, undefined, {
          supportsAudioInput: true,
        }),
      );
      expect(snapshot.slashCommands).toEqual(expectedCommands);
      expect(snapshot.workspaceSnapshots?.[0]?.cwd).toBe("/workspace");
    }),
  );

  it.effect("distinguishes missing executables from a failed installed executable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const failures = [
        {
          error: new EffectAcpErrors.AcpSpawnError({ cause: { code: "ENOENT" } }),
          installed: false,
        },
        {
          error: new EffectAcpErrors.AcpSpawnError({ cause: { code: "EACCES" } }),
          installed: true,
        },
        {
          error: new ProviderSetupError({
            instanceId,
            operation: "resolve",
            detail: "Antigravity is not installed.",
          }),
          installed: false,
        },
      ];
      for (const { error, installed } of failures) {
        yield* harness.provider.onSessionStarted(started, "/workspace");
        yield* harness.provider.onAvailableCommands(commands, "/workspace");
        yield* Ref.set(harness.probe, Effect.fail(error));
        const snapshot = yield* harness.provider.snapshot.refresh;
        expect(snapshot).toMatchObject({
          installed,
          status: "error",
          auth: { status: "authenticated" },
        });
        expect(snapshot.models).toHaveLength(installed ? 11 : 0);
        expect(snapshot.slashCommands).toHaveLength(installed ? 2 : 0);
        expect(snapshot.workspaceSnapshots).toHaveLength(installed ? 1 : 0);
        expect(snapshot.supportsTextGeneration).toBe(installed);
      }
    }),
  );

  it.effect("keeps discovered workspace skills through session and command updates", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const skills = [
        {
          name: "deploy",
          description: "Ship it",
          path: "/workspace/.agent/skills/deploy",
          enabled: true,
        },
      ];
      const discovered = yield* harness.provider.snapshotForCwd("/workspace", skills);
      expect(discovered.skills).toEqual(skills);
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");
      const after = yield* harness.provider.snapshot.getSnapshot;
      expect(after.workspaceSnapshots?.find((entry) => entry.cwd === "/workspace")?.skills).toEqual(
        skills,
      );
      expect((yield* harness.provider.snapshotForCwd("/workspace")).skills).toEqual(skills);

      const rescanned = [
        ...skills,
        { name: "review", path: "/workspace/.agent/skills/review", enabled: true },
      ];
      yield* harness.provider.snapshotForCwd("/workspace", rescanned);
      yield* harness.provider.onSessionStarted(started, "/workspace");
      expect(
        (yield* harness.provider.snapshot.getSnapshot).workspaceSnapshots?.find(
          (entry) => entry.cwd === "/workspace",
        )?.skills,
      ).toEqual(rescanned);
    }),
  );

  it.effect("offers only the bundled skills agy lists as commands", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      const personal = { name: "deploy", path: "/home/.gemini/skills/deploy", enabled: true };
      const listed = {
        name: "plan",
        path: "/profile/builtin/plan",
        scope: "system",
        enabled: true,
      };
      const inactive = {
        name: "theme",
        path: "/profile/builtin/theme",
        scope: "system",
        enabled: true,
      };
      yield* harness.provider.snapshotForCwd("/workspace", [personal, listed, inactive]);
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onAvailableCommands(commands, "/workspace");

      const snapshot = yield* harness.provider.snapshot.getSnapshot;
      expect(
        snapshot.workspaceSnapshots?.find((entry) => entry.cwd === "/workspace")?.skills,
      ).toEqual([personal, listed]);
      expect((yield* harness.provider.snapshotForCwd("/workspace")).skills).toEqual([
        personal,
        listed,
      ]);
    }),
  );

  it.effect(
    "publishes limits, retains a successful read on failure, and clears them on sign-out",
    () =>
      Effect.gen(function* () {
        const limits: ServerProviderUsageLimits = {
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [
            {
              id: "3p-weekly",
              kind: "weekly",
              label: "Claude & GPT (shared) · Weekly",
              usedPercent: 75,
            },
          ],
        };
        const usage = yield* Ref.make(limits);
        const reads = yield* Ref.make(0);
        const harness = yield* makeHarness({
          probeUsage: Ref.update(reads, (count) => count + 1).pipe(Effect.andThen(Ref.get(usage))),
        });
        const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
        yield* harness.initialize;
        expect((yield* published)?.usageLimits).toEqual(limits);
        // A health check inside the refresh interval does not launch agy again.
        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* harness.provider.snapshot.refresh;
        expect(yield* Ref.get(reads)).toBe(1);
        yield* TestClock.adjust("5 minutes");
        // The second health check is the one the failed background read triggers.
        const checks = yield* Ref.make(0);
        const failedReadApplied = yield* Deferred.make<void>();
        yield* Ref.set(
          harness.probe,
          Ref.updateAndGet(checks, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 2 ? Deferred.succeed(failedReadApplied, undefined) : Effect.void,
            ),
            Effect.as(initializeResult),
          ),
        );

        yield* Ref.set(usage, {
          checkedAt: "2026-10-09T12:01:00.000Z",
          windows: [],
          unavailable: { reason: "probeFailed" },
        });
        yield* harness.provider.snapshot.refresh;
        yield* Deferred.await(failedReadApplied);
        expect((yield* harness.provider.snapshot.getSnapshot).usageLimits).toEqual(limits);
        // Refreshes are serialized: this one waits out the failed read's republish, so only
        // sign-out itself can clear the published limits below.
        yield* harness.provider.snapshot.refresh;
        const cleared = yield* harness.nextPublish((snapshot) => !snapshot.usageLimits);
        yield* harness.provider.onSignedOut;
        expect((yield* harness.provider.snapshot.getSnapshot).usageLimits).toBeUndefined();
        // Subscribers see the old account's limits removed too, not only getSnapshot.
        expect((yield* cleared)?.usageLimits).toBeUndefined();
        yield* Ref.set(usage, {
          checkedAt: "2026-10-09T12:02:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported" },
        });
        const unsupported = yield* harness.nextPublish(
          (snapshot) => snapshot.usageLimits?.unavailable?.reason === "unsupported",
        );
        yield* harness.provider.snapshot.refresh;
        expect((yield* unsupported)?.usageLimits?.windows).toEqual([]);
      }),
  );

  it.effect("never publishes the previous account's limits under a new session email", () =>
    Effect.gen(function* () {
      let email: string | undefined;
      const harness = yield* makeHarness({
        readAccountEmail: Effect.sync(() => email),
        probeUsage: Effect.sync(() => ({
          checkedAt: "2026-10-09T12:00:00.000Z",
          cliEmail: email,
          windows: [{ id: "5h", kind: "session", label: "Session", usedPercent: email ? 20 : 75 }],
        })),
      });
      const initial = yield* harness.nextPublish((s) => !!s.usageLimits);
      yield* harness.initialize;
      expect((yield* initial)?.usageLimits?.windows[0]?.usedPercent).toBe(75);

      email = "new@example.com";
      const check = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
      yield* Ref.set(harness.probe, Deferred.await(check));
      const changed = yield* (yield* harness.nextPublish((s) => s.auth.email === email)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      const fresh = yield* harness.nextPublish(
        (s) => s.usageLimits?.windows[0]?.usedPercent === 20,
      );
      yield* harness.provider.onSessionStarted(started);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(check, initializeResult);
      expect((yield* Fiber.join(changed))?.usageLimits).toBeUndefined();
      expect((yield* fresh)?.auth.email).toBe(email);
    }),
  );

  it.effect("keeps the CLI sign-in message and allows a manual refresh after signing back in", () =>
    Effect.gen(function* () {
      let email: string | undefined = "first@example.com";
      let cached: string | undefined;
      const harness = yield* makeHarness({
        readAccountEmail: Effect.sync(() => cached),
        probeUsage: Effect.sync(() => {
          cached = email;
          return {
            checkedAt: "2026-10-09T12:00:00.000Z",
            ...(email
              ? {
                  cliEmail: email,
                  windows: [{ id: "5h", kind: "session", label: "Session", usedPercent: 10 }],
                }
              : { windows: [], unavailable: { reason: "unsupported", message: "Sign in" } }),
          };
        }),
      });
      const initial = yield* harness.nextPublish((s) => !!s.usageLimits);
      yield* harness.initialize;
      yield* initial;
      const refresh = harness.provider.snapshot.refreshUsage!;
      const signedOut = yield* harness.nextPublish((s) => !s.auth.email);
      email = undefined;
      yield* refresh({ fresh: true });
      expect((yield* signedOut)?.usageLimits?.unavailable?.message).toBe("Sign in");
      email = "second@example.com";
      const back = yield* harness.nextPublish(
        (s) => s.auth.email === email && !!s.usageLimits?.windows.length,
      );
      yield* refresh({ fresh: true });
      expect((yield* back)?.auth.email).toBe(email);
    }),
  );

  it.effect("only a user's limits refresh starts a quota read inside the interval", () =>
    Effect.gen(function* () {
      const limits = (usedPercent: number) =>
        ({
          checkedAt: "2026-10-09T12:00:00.000Z",
          windows: [{ id: "gemini-weekly", kind: "weekly", label: "Gemini · Weekly", usedPercent }],
        }) satisfies ServerProviderUsageLimits;
      const reads = yield* Ref.make(0);
      const usage = yield* Ref.make<Effect.Effect<ServerProviderUsageLimits>>(
        Effect.succeed(limits(99)),
      );
      const harness = yield* makeHarness({
        probeUsage: Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(usage)),
          Effect.flatten,
        ),
      });
      const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
      yield* harness.initialize;
      expect((yield* published)?.usageLimits).toEqual(limits(99));
      yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
      const refreshUsage = harness.provider.snapshot.refreshUsage!;
      // A read is forked, so flush scheduled fibers before asserting no new read started.
      const expectReads = (count: number) =>
        TestClock.adjust(0).pipe(
          Effect.andThen(Ref.get(reads)),
          Effect.map((actual) => expect(actual).toBe(count)),
        );

      // Each failed turn over quota asks again. After a completed read, none launches agy.
      yield* refreshUsage();
      yield* expectReads(1);
      yield* refreshUsage();
      yield* expectReads(1);

      const readStarted = yield* Deferred.make<void>();
      const readResult = yield* Deferred.make<ServerProviderUsageLimits>();
      yield* Ref.set(
        usage,
        Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(readResult))),
      );
      const refreshed = yield* harness.nextPublish(
        (snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === 100,
      );
      // Concurrent user refreshes share one read, and a later one joins it while it runs.
      yield* Effect.all([refreshUsage({ fresh: true }), refreshUsage({ fresh: true })], {
        concurrency: "unbounded",
      });
      yield* Deferred.await(readStarted);
      yield* refreshUsage({ fresh: true });
      yield* expectReads(2);
      yield* Deferred.succeed(readResult, limits(100));
      expect((yield* refreshed)?.usageLimits).toEqual(limits(100));
      // Failed turns and health checks keep the interval after the user's read.
      yield* refreshUsage();
      yield* harness.provider.snapshot.refresh;
      yield* expectReads(2);
    }),
  );

  it.effect("reports ready and starts sessions while one shared quota read is pending", () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0);
      const readStarted = yield* Deferred.make<void>();
      const readResult = yield* Deferred.make<ServerProviderUsageLimits>();
      const harness = yield* makeHarness({
        probeUsage: Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Deferred.succeed(readStarted, undefined)),
          Effect.andThen(Deferred.await(readResult)),
        ),
      });
      const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
      yield* harness.initialize;
      yield* Deferred.await(readStarted);
      yield* harness.provider.onSessionStarted(started, "/workspace");
      yield* harness.provider.onSessionStarted(started, "/other");
      const ready = yield* harness.provider.snapshot.getSnapshot;
      expect(ready).toMatchObject({ status: "ready", auth: { status: "authenticated" } });
      expect(ready.usageLimits).toBeUndefined();
      expect(yield* Ref.get(reads)).toBe(1);
      const limits = {
        checkedAt: "2026-10-09T12:00:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 10 }],
      } satisfies ServerProviderUsageLimits;
      yield* Deferred.succeed(readResult, limits);
      expect((yield* published)?.usageLimits).toEqual(limits);
    }),
  );

  it.effect.each([false, true])("clears revoked Auto ownership (read in flight: %s)", (inFlight) =>
    Effect.gen(function* () {
      let allowed = true;
      const email = "person@example.com";
      const modes = ["approval-required", "auto"] as const;
      const reads = yield* Ref.make(0);
      const limits = {
        checkedAt: "2026-10-09T12:00:00.000Z",
        windows: [{ id: "5h", kind: "session", label: "Session", usedPercent: 10 }],
      } satisfies ServerProviderUsageLimits;
      const usage = yield* Ref.make<Effect.Effect<ServerProviderUsageLimits>>(
        Effect.succeed(limits),
      );
      const harness = yield* makeHarness({
        usageAccess: Effect.sync(() => allowed),
        readAccountEmail: Effect.succeed(email),
        rememberedRuntimeModes: { modes, accountEmail: email },
        probeUsage: Ref.update(reads, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(usage)),
          Effect.flatten,
        ),
      });
      const initial = yield* harness.nextPublish(
        (snapshot) => !!snapshot.usageLimits?.windows.length,
      );
      yield* harness.initialize;
      expect((yield* initial)?.auth.email).toBe(email);
      yield* TestClock.adjust(0);
      const hungCheck = yield* Deferred.make<EffectAcpSchema.InitializeResponse>();
      yield* Ref.set(harness.probe, Deferred.await(hungCheck));
      const refresh = harness.provider.snapshot.refreshUsage!;
      const readStarted = yield* Deferred.make<void>();
      const finishRead = yield* Deferred.make<ServerProviderUsageLimits>();
      yield* Ref.set(
        usage,
        Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(finishRead))),
      );

      yield* refresh({ fresh: true });
      if (inFlight) yield* Deferred.await(readStarted);
      allowed = false;
      yield* Deferred.succeed(finishRead, {
        ...limits,
        windows: [{ ...limits.windows[0]!, usedPercent: 50 }],
      });
      yield* TestClock.adjust(0);
      expect((yield* harness.provider.snapshot.getSnapshot).usageLimits?.windows).toEqual(
        limits.windows,
      );
      yield* refresh({ fresh: true });

      const snapshot = yield* harness.provider.snapshot.getSnapshot;
      expect(yield* Ref.get(reads)).toBe(inFlight ? 2 : 1);
      expect(snapshot.auth.email).toBeUndefined();
      expect(snapshot.usageLimits).toMatchObject({ needsUsageAccess: true, windows: [] });
      expect(yield* Ref.get(harness.savedRuntimeModes)).toEqual([
        { modes, accountEmail: undefined },
      ]);
      yield* Deferred.succeed(hungCheck, initializeResult);
    }),
  );

  it.effect(
    "revoked usage access blocks user refreshes and clears limits while a check hangs; a grant reads",
    () =>
      Effect.gen(function* () {
        const limits = (usedPercent: number) =>
          ({
            checkedAt: "2026-10-09T12:00:00.000Z",
            windows: [
              { id: "gemini-weekly", kind: "weekly", label: "Gemini · Weekly", usedPercent },
            ],
          }) satisfies ServerProviderUsageLimits;
        let allowed = true;
        const reads = yield* Ref.make(0);
        const usage = yield* Ref.make<Effect.Effect<ServerProviderUsageLimits>>(
          Effect.succeed(limits(10)),
        );
        const accountEmail = yield* Ref.make<Effect.Effect<string | undefined>>(
          Effect.succeed("person@example.com"),
        );
        const writeStarted = yield* Deferred.make<void>();
        const finishWrite = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          usageAccess: Effect.sync(() => allowed),
          readAccountEmail: Effect.flatten(Ref.get(accountEmail)),
          rememberedRuntimeModes: {
            modes: ["approval-required", "auto"],
            accountEmail: "person@example.com",
          },
          runtimeModesWriteAvailable: Deferred.succeed(writeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishWrite)),
            Effect.as(true),
          ),
          probeUsage: Ref.update(reads, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(usage)),
            Effect.flatten,
          ),
        });
        const published = yield* harness.nextPublish((snapshot) => !!snapshot.usageLimits);
        yield* harness.initialize;
        expect((yield* published)?.usageLimits).toEqual(limits(10));

        // Past the throttle, a health check starts a read that is still running at revocation.
        yield* TestClock.adjust("5 minutes");
        const readStarted = yield* Deferred.make<void>();
        const readResult = yield* Deferred.make<ServerProviderUsageLimits>();
        yield* Ref.set(
          usage,
          Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Deferred.await(readResult))),
        );
        yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
        yield* harness.provider.snapshot.refresh;
        yield* Deferred.await(readStarted);
        // The next health check hangs and holds the refresh lock.
        const hungCheckEntered = yield* Deferred.make<void>();
        const hungCheck = yield* Deferred.make<EffectAcpSchema.InitializeResponse, ProbeError>();
        yield* Ref.set(
          harness.probe,
          Deferred.succeed(hungCheckEntered, undefined).pipe(
            Effect.andThen(Deferred.await(hungCheck)),
          ),
        );
        const hungRefresh = yield* harness.provider.snapshot.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(hungCheckEntered);
        // A session is still reading the account's address.
        const emailReadStarted = yield* Deferred.make<void>();
        const emailResult = yield* Deferred.make<string>();
        yield* Ref.set(
          accountEmail,
          Deferred.succeed(emailReadStarted, undefined).pipe(
            Effect.andThen(Deferred.await(emailResult)),
          ),
        );
        const session = yield* harness.provider
          .onSessionStarted(startedWithModes(["default", "auto"]))
          .pipe(Effect.forkChild);
        yield* Deferred.await(emailReadStarted);

        allowed = false;
        const denied = yield* harness.nextPublish(
          (snapshot) => snapshot.usageLimits?.needsUsageAccess === true,
        );
        const publishedDenial = yield* denied.pipe(Effect.forkChild({ startImmediately: true }));
        const refreshUsage = harness.provider.snapshot.refreshUsage!;
        // Forked and fresh, as the registry runs it when the permission changes.
        const revocation = yield* refreshUsage({ fresh: true }).pipe(Effect.forkChild);
        yield* Deferred.await(writeStarted);
        yield* TestClock.adjust(0);
        expect(publishedDenial.pollUnsafe()).toBeDefined();
        const deniedSnapshot = yield* Fiber.join(publishedDenial);
        expect(deniedSnapshot?.usageLimits?.windows).toEqual([]);
        expect(deniedSnapshot?.auth.email).toBeUndefined();
        yield* Deferred.succeed(finishWrite, undefined);
        yield* Fiber.join(revocation);
        yield* Deferred.succeed(emailResult, "person@example.com");
        yield* Fiber.join(session);
        expect((yield* harness.provider.snapshot.getSnapshot).auth.email).toBeUndefined();
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)).toEqual({
          modes: ["approval-required", "auto"],
          accountEmail: undefined,
        });
        // Neither the read nor the check from before the revocation can restore limits.
        yield* Deferred.succeed(readResult, limits(20));
        yield* Deferred.succeed(hungCheck, initializeResult);
        expect((yield* Fiber.join(hungRefresh)).usageLimits).toMatchObject({
          windows: [],
          needsUsageAccess: true,
        });
        expect(yield* Ref.get(reads)).toBe(2);
        // A user's refresh cannot read while access is denied.
        yield* refreshUsage({ fresh: true });
        yield* TestClock.adjust(0);
        expect(yield* Ref.get(reads)).toBe(2);

        // Still inside the throttle of the last read, a new grant reads again.
        allowed = true;
        yield* Ref.set(accountEmail, Effect.succeed("another@example.com"));
        yield* Ref.set(usage, Effect.succeed({ ...limits(30), cliEmail: "another@example.com" }));
        const fresh = yield* harness.nextPublish(
          (snapshot) => snapshot.usageLimits?.windows[0]?.usedPercent === 30,
        );
        yield* refreshUsage({ fresh: true });
        expect((yield* fresh)?.usageLimits).toEqual(limits(30));
        expect(yield* Ref.get(reads)).toBe(3);
        yield* harness.provider.onSessionStarted(
          startedWithModes(["default", "accept-edits", "plan"]),
        );
        expect((yield* harness.provider.snapshot.getSnapshot).supportedRuntimeModes).not.toContain(
          "auto",
        );
        expect((yield* Ref.get(harness.savedRuntimeModes)).at(-1)?.modes).not.toContain("auto");
        // Automatic refreshes keep the interval again.
        yield* refreshUsage();
        yield* TestClock.adjust(0);
        expect(yield* Ref.get(reads)).toBe(3);
      }),
  );
});

it.layer(makeLayerTest(true))("Antigravity periodic health checks", (it) => {
  it.effect("rechecks a ready provider after one failed periodic check before publishing it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.initialize;
      yield* harness.provider.onSessionStarted(started, "/workspace");
      expect((yield* harness.provider.snapshot.getSnapshot).status).toBe("ready");
      const published = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
      yield* harness.provider.snapshot.streamChanges.pipe(
        Stream.runForEach((snapshot) => Ref.update(published, (all) => [...all, snapshot])),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Ref.set(
        harness.probe,
        Effect.fail(EffectAcpErrors.AcpRequestError.internalError("probe failed")),
      );

      yield* TestClock.adjust("5 minutes");

      expect((yield* harness.provider.snapshot.getSnapshot).status).toBe("ready");
      expect((yield* Ref.get(published)).map((snapshot) => snapshot.status)).not.toContain("error");

      yield* Ref.set(harness.probe, Effect.succeed(initializeResult));
      yield* TestClock.adjust("30 seconds");
      const failProbe = yield* Deferred.make<void>();
      yield* Ref.set(
        harness.probe,
        Deferred.await(failProbe).pipe(
          Effect.andThen(
            Effect.fail(EffectAcpErrors.AcpRequestError.internalError("probe failed")),
          ),
        ),
      );
      yield* TestClock.adjust("5 minutes");
      yield* harness.provider.onSignedOut;
      yield* Deferred.succeed(failProbe, undefined);
      yield* TestClock.adjust("30 seconds");

      const auth = (yield* Ref.get(published)).map((snapshot) => snapshot.auth.status);
      expect(auth.slice(auth.indexOf("unauthenticated"))).not.toContain("authenticated");
      expect(auth.at(-1)).toBe("unauthenticated");
    }),
  );
});
