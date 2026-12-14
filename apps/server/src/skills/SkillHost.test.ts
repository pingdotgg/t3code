import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  SecretProviderId,
  ServerProvider,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillHost from "./SkillHost.ts";

const decodeProvider = Schema.decodeUnknownEffect(ServerProvider);

const liveInstance = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled: boolean;
  readonly displayName?: string;
  readonly skillTarget?: { readonly directory: string; readonly readsSharedDirectory?: boolean };
}): ProviderInstance =>
  ({
    instanceId: input.instanceId,
    driverKind: ProviderDriverKind.make(input.driver),
    continuationIdentity: {
      driverKind: ProviderDriverKind.make(input.driver),
      continuationKey: input.instanceId,
    },
    displayName: input.displayName,
    enabled: input.enabled,
    ...(input.skillTarget === undefined ? {} : { skillTarget: input.skillTarget }),
    snapshot: {},
    orchestrationAdapter: {},
    textGeneration: {},
  }) as unknown as ProviderInstance;

it.effect("includes default providers and respects per-account skill homes", () =>
  Effect.gen(function* () {
    const host = yield* SkillHost.SkillHost;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const targets = yield* host.targets;
    expect(targets.find((entry) => entry.id === "codex")?.directory).toBe("/fixture/.codex/skills");
    expect(targets.find((entry) => entry.id === "claudeAgent")?.directory).toBe(
      "/fixture/.claude/skills",
    );
    expect(targets.find((entry) => entry.id === "work")?.directory).toBe(
      "/fixture/.codex-work/skills",
    );
    expect(targets.find((entry) => entry.id === "claude-work")?.directory).toBe(
      "/fixture/claude-work/skills",
    );
    expect(targets.find((entry) => entry.id === "secret-home")?.directory).toBe(
      "/fixture/secret-home/skills",
    );
    expect(targets.find((entry) => entry.id === "byok")?.directory).toBe(
      `${stateDir}/providers/codex/byok/byok/skills`,
    );
    expect(targets.find((entry) => entry.id === "antigravity")?.directory).toBe(
      "/fixture/.gemini/config/skills",
    );
    expect(targets.find((entry) => entry.id === "cursor")).toBeUndefined();
    expect(targets.find((entry) => entry.id === "opencode")).toBeUndefined();
    expect(targets.find((entry) => entry.id === "directory:codebuddy")).toBeUndefined();
  }).pipe(
    Effect.provide(
      SkillHost.layer.pipe(
        Layer.provide(
          Layer.mock(SecretResolver.SecretResolver)({
            read: () => Effect.succeed(["/fixture/secret-home"]),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                work: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: "~/.codex-work" },
                },
                "claude-work": {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/fixture/claude-work" }],
                },
                "secret-home": {
                  driver: ProviderDriverKind.make("codex"),
                  environment: [
                    {
                      name: "CODEX_HOME",
                      value: {
                        provider: SecretProviderId.make("vault"),
                        reference: "op://vault/agent/home",
                      },
                    },
                  ],
                },
                byok: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { connectionMode: "byok", homePath: "/fixture/ignored-config" },
                  environment: [{ name: "CODEX_HOME", value: "/fixture/ignored-environment" }],
                },
                antigravity: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: true,
                },
              },
            }),
          }),
        ),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(Sqlite.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest("/fixture", { prefix: "t3-skill-host-" })),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/fixture")),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
      ),
    ),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("reads skill targets from live provider instances", () =>
  Effect.gen(function* () {
    const host = yield* SkillHost.SkillHost;
    const targets = yield* host.targets;
    expect(targets.find((entry) => entry.id === "live-claude")).toEqual({
      id: "live-claude",
      label: "Live Claude",
      directory: "/live/claude/skills",
      providerInstanceId: "live-claude",
    });
    expect(targets.find((entry) => entry.id === "live-open")).toEqual({
      id: "live-open",
      label: "OpenCode",
      directory: "/live/open/skills",
      providerInstanceId: "live-open",
    });
    expect(targets.find((entry) => entry.id === "live-disabled")).toBeUndefined();
    expect(targets.find((entry) => entry.id === "live-no-target")).toBeUndefined();
    // Enabled configured instances absent from the live registry still resolve from settings.
    expect(targets.find((entry) => entry.id === "codex")?.directory).toBe("/fixture/.codex/skills");
    expect(targets.find((entry) => entry.id === "claudeAgent")?.directory).toBe(
      "/fixture/.claude/skills",
    );
  }).pipe(
    Effect.provide(
      SkillHost.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              getInstance: () => Effect.undefined,
              listInstances: Effect.succeed([
                liveInstance({
                  instanceId: "live-claude",
                  driver: "claudeAgent",
                  enabled: true,
                  displayName: "Live Claude",
                  skillTarget: { directory: "/live/claude/skills", readsSharedDirectory: false },
                }),
                liveInstance({
                  instanceId: "live-open",
                  driver: "opencode",
                  enabled: true,
                  skillTarget: { directory: "/live/open/skills", readsSharedDirectory: true },
                }),
                liveInstance({
                  instanceId: "live-disabled",
                  driver: "codex",
                  enabled: false,
                  skillTarget: { directory: "/live/disabled/skills", readsSharedDirectory: false },
                }),
                liveInstance({ instanceId: "live-no-target", driver: "codex", enabled: true }),
              ]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.die("unused"),
            }),
          ),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
        ),
        Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
        ),
        Layer.provide(Sqlite.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest("/fixture", { prefix: "t3-skill-host-" })),
        Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/fixture")),
        Layer.provide(Layer.succeed(HostProcess.Environment, {})),
      ),
    ),
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("refreshes provider skill discoveries after a shared location changes", () =>
  Effect.gen(function* () {
    const cached = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
    const refreshedInstances = yield* Ref.make<ReadonlyArray<string>>([]);
    const provider = yield* decodeProvider({
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      skills: [
        {
          name: "review",
          path: "/fixture/.agents/skills/review/SKILL.md",
          scope: "user",
          enabled: true,
        },
      ],
    });
    const host = yield* SkillHost.SkillHost.pipe(
      Effect.provide(
        SkillHost.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(cached),
              refresh: () => Ref.set(cached, [provider]).pipe(Effect.as([provider])),
              refreshInstance: (id) =>
                Ref.update(refreshedInstances, (items) => [...items, id]).pipe(Effect.as([])),
            }),
          ),
          Layer.provide(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  antigravity: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  "antigravity-work": {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                },
              }),
            }),
          ),
          Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(ServerConfig.layerTest("/fixture", { prefix: "t3-skill-host-" })),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/fixture")),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        ),
      ),
    );
    expect(yield* host.discovered).toEqual([]);
    yield* host.refresh([
      { id: "directory:shared", label: "Shared", directory: "/fixture/.agents/skills" },
    ]);
    expect(yield* host.discovered).toEqual([
      { name: "review", path: "/fixture/.agents/skills/review/SKILL.md", provider: "codex" },
    ]);
    yield* host.refresh([
      { id: "custom-gemini", label: "Custom", directory: "/fixture/.gemini/config/skills" },
    ]);
    expect((yield* Ref.get(refreshedInstances)).toSorted()).toEqual([
      "antigravity",
      "antigravity-work",
    ]);
    yield* Ref.set(refreshedInstances, []);
    yield* host.refresh([
      {
        id: "custom-cli",
        label: "Antigravity CLI",
        directory: "/fixture/.gemini/antigravity-cli/skills",
      },
    ]);
    expect((yield* Ref.get(refreshedInstances)).toSorted()).toEqual([
      "antigravity",
      "antigravity-work",
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
