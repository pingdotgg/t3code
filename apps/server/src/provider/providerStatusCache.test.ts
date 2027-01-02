import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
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
      // Codex lists no modes until its check, so these must not restrict the hydrated provider.
      supportedRuntimeModes: ["approval-required"],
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

  it("keeps the cached runtime modes over the ones a driver assumes before its check", () => {
    const fx = ProviderDriverKind.make("fx");
    const hydrated = hydrateCachedProvider({
      cachedProvider: makeProvider(fx, { supportedRuntimeModes: ["approval-required", "auto"] }),
      fallbackProvider: makeProvider(fx, {
        supportedRuntimeModes: ["approval-required", "auto", "full-access"],
      }),
    });
    assert.deepStrictEqual(hydrated.supportedRuntimeModes, ["approval-required", "auto"]);
  });
});
