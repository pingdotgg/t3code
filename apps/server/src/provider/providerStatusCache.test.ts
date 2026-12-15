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
      models: [
        {
          slug: "gpt-5-mini",
          name: "GPT-5 Mini",
          isCustom: false,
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
        message: cachedCodex.message,
      },
    );
  });

  it("ignores cached auth and models when both snapshots declare different auth.type values", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const cachedPersonal = makeProvider(antigravity, {
      auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
      models: [
        {
          slug: "gemini-personal",
          name: "Gemini Personal",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackApiKey = makeProvider(antigravity, {
      status: "warning",
      auth: { status: "unknown", type: "gemini-api-key" },
      models: [],
      message: "Checking Antigravity availability.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedPersonal,
        fallbackProvider: fallbackApiKey,
      }),
      fallbackApiKey,
    );

    // Matching auth.type hydrates normally.
    const fallbackPersonal = makeProvider(antigravity, {
      status: "warning",
      auth: { status: "unknown", type: "oauth-personal" },
      models: [],
    });
    const hydratedPersonal = hydrateCachedProvider({
      cachedProvider: cachedPersonal,
      fallbackProvider: fallbackPersonal,
    });
    assert.deepStrictEqual(hydratedPersonal.auth, cachedPersonal.auth);
    assert.deepStrictEqual(hydratedPersonal.models, cachedPersonal.models);

    // Drivers without auth.type on fallback continue to hydrate normally.
    const fallbackUntyped = makeProvider(CODEX_DRIVER, {
      status: "warning",
      auth: { status: "unknown" },
      models: [],
    });
    const cachedTyped = makeProvider(CODEX_DRIVER, {
      auth: { status: "authenticated", type: "chatgpt" },
      models: [
        {
          slug: "gpt-5",
          name: "GPT-5",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const hydratedCodex = hydrateCachedProvider({
      cachedProvider: cachedTyped,
      fallbackProvider: fallbackUntyped,
    });
    assert.deepStrictEqual(hydratedCodex.auth, cachedTyped.auth);
    assert.deepStrictEqual(hydratedCodex.models, cachedTyped.models);
  });
});
