import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";

import { hydrateCachedProvider } from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeProvider = (
  provider: ProviderDriverKind,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: defaultInstanceIdForDriver(provider),
  driver: provider,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-11T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

it.layer(NodeServices.layer)("providerStatusCache", (it) => {
  it("hydrates cached provider status while preserving current settings-derived models", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      auth: { status: "authenticated", subscriptionSharing: true },
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
          supportsAudioInput: true,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Cached message",
      skills: [
        {
          name: "github:gh-fix-ci",
          path: "/tmp/skills/gh-fix-ci/SKILL.md",
          enabled: true,
          displayName: "CI Debug",
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      auth: { status: "unknown", subscriptionSharing: true },
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      message: "Pending refresh",
    });

    const cliCache = { ...cachedCodex, auth: { status: "authenticated" as const } };
    assert.strictEqual(
      hydrateCachedProvider({ cachedProvider: cliCache, fallbackProvider: fallbackCodex }),
      fallbackCodex,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      {
        ...fallbackCodex,
        models: [
          ...fallbackCodex.models,
          {
            slug: "gpt-5-mini",
            name: "GPT-5 Mini",
            isCustom: false,
            supportsAudioInput: false,
            capabilities: emptyCapabilities,
          },
        ],
        installed: cachedCodex.installed,
        version: cachedCodex.version,
        status: cachedCodex.status,
        auth: cachedCodex.auth,
        checkedAt: cachedCodex.checkedAt,
        slashCommands: cachedCodex.slashCommands,
        skills: cachedCodex.skills,
        modelsIncomplete: true,
        message: cachedCodex.message,
      },
    );
  });

  it("restores only the modes a driver leaves to its check, when the cached check found them", () => {
    const modesAfter = (
      cached: ServerProvider["supportedRuntimeModes"],
      declared: ServerProvider["supportedRuntimeModes"],
      runtimeModesConfirmedByCheck?: ReadonlyArray<"full-access">,
    ) =>
      hydrateCachedProvider({
        cachedProvider: makeProvider(CODEX_DRIVER, { supportedRuntimeModes: cached }),
        fallbackProvider: makeProvider(CODEX_DRIVER, { supportedRuntimeModes: declared }),
        runtimeModesConfirmedByCheck,
      }).supportedRuntimeModes;
    const withFullAccess = ["approval-required", "auto", "full-access"] as const;
    const withoutFullAccess = ["approval-required", "auto"] as const;

    assert.deepStrictEqual(
      modesAfter(withFullAccess, withoutFullAccess, ["full-access"]),
      withFullAccess,
    );
    assert.deepStrictEqual(
      modesAfter(withoutFullAccess, withoutFullAccess, ["full-access"]),
      withoutFullAccess,
    );
    // A fixed list that gained Auto since the cache was written stays as this build declares it.
    assert.deepStrictEqual(
      modesAfter(["approval-required", "full-access"], withFullAccess),
      withFullAccess,
    );
    assert.deepStrictEqual(modesAfter(withFullAccess, withoutFullAccess), withoutFullAccess);
  });
});
