import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { assert, it } from "@effect/vitest";

import {
  hydrateCachedProvider,
  readProviderStatusCache,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const emptyCapabilities = createModelCapabilities({ optionDescriptors: [] });
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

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

  it("hydrates cached usageLimits with original checkedAt only when authenticated and correlated", () => {
    const usageLimits = {
      checkedAt: "2026-04-10T11:55:00.000Z",
      windows: [{ id: "session", kind: "session" as const, label: "Session", usedPercent: 42 }],
    };
    const cachedAuthenticated = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      auth: { status: "authenticated" },
      usageLimits,
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-11T00:00:00.000Z",
      auth: { status: "unknown" },
    });

    const hydrated = hydrateCachedProvider({
      cachedProvider: cachedAuthenticated,
      fallbackProvider: fallbackCodex,
    });
    assert.deepStrictEqual(hydrated.usageLimits, usageLimits);
    assert.strictEqual(hydrated.usageLimits?.checkedAt, "2026-04-10T11:55:00.000Z");

    const cachedUnauthenticated = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      auth: { status: "unauthenticated" },
      usageLimits,
    });
    const hydratedUnauthenticated = hydrateCachedProvider({
      cachedProvider: cachedUnauthenticated,
      fallbackProvider: fallbackCodex,
    });
    assert.isUndefined(hydratedUnauthenticated.usageLimits);

    const mismatchedSharingFallback = makeProvider(CODEX_DRIVER, {
      auth: { status: "unknown", subscriptionSharing: true },
    });
    assert.strictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedAuthenticated,
        fallbackProvider: mismatchedSharingFallback,
      }),
      mismatchedSharingFallback,
    );
  });

  it.effect("writes compact single-line JSON that round-trips cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "provider-status-cache-" });
      const filePath = path.join(tempDir, "codex.json");
      const provider = makeProvider(CODEX_DRIVER, {
        usageLimits: {
          checkedAt: "2026-04-10T11:55:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 18 }],
        },
      });
      yield* writeProviderStatusCache({ filePath, provider });
      const raw = yield* fs.readFileString(filePath);
      assert.isFalse(raw.includes("\n"));
      const parsed = yield* readProviderStatusCache(filePath);
      assert.deepStrictEqual(parsed, provider);
    }),
  );

  it("rejects cached hydration when continuation.groupKey or auth.type mismatches fallback", () => {
    const cached = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      continuation: { groupKey: "group-a" },
      auth: { status: "authenticated", type: "chatgpt" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 50 }],
      },
    });

    const mismatchedGroupFallback = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "group-b" },
      auth: { status: "unknown", type: "chatgpt" },
    });
    assert.strictEqual(
      hydrateCachedProvider({ cachedProvider: cached, fallbackProvider: mismatchedGroupFallback }),
      mismatchedGroupFallback,
    );

    const mismatchedAuthTypeFallback = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "group-a" },
      auth: { status: "unknown", type: "apiKey" },
    });
    assert.strictEqual(
      hydrateCachedProvider({
        cachedProvider: cached,
        fallbackProvider: mismatchedAuthTypeFallback,
      }),
      mismatchedAuthTypeFallback,
    );

    const matchingFallback = makeProvider(CODEX_DRIVER, {
      continuation: { groupKey: "group-a" },
      auth: { status: "unknown", type: "chatgpt" },
    });
    const hydrated = hydrateCachedProvider({
      cachedProvider: cached,
      fallbackProvider: matchingFallback,
    });
    assert.deepStrictEqual(hydrated.usageLimits, cached.usageLimits);
  });

  it("omits cached usageLimits when cached auth.status is unknown unless consent or external marker", () => {
    const fallback = makeProvider(CODEX_DRIVER, { auth: { status: "unknown" } });

    const unknownWithWindows = makeProvider(CODEX_DRIVER, {
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
      },
    });
    assert.isUndefined(
      hydrateCachedProvider({ cachedProvider: unknownWithWindows, fallbackProvider: fallback })
        .usageLimits,
    );

    const unknownNeedsAccess = makeProvider(CODEX_DRIVER, {
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [],
        needsUsageAccess: true,
      },
    });
    assert.deepStrictEqual(
      hydrateCachedProvider({ cachedProvider: unknownNeedsAccess, fallbackProvider: fallback })
        .usageLimits,
      unknownNeedsAccess.usageLimits,
    );

    const unknownExternalUsage = makeProvider(CODEX_DRIVER, {
      auth: { status: "unknown" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [],
        externalUsage: { label: "Dashboard", url: "https://example.test/usage" },
      },
    });
    assert.deepStrictEqual(
      hydrateCachedProvider({ cachedProvider: unknownExternalUsage, fallbackProvider: fallback })
        .usageLimits,
      unknownExternalUsage.usageLimits,
    );
  });

  it("enforces usageAccess consent on cached hydration for antigravity, opencode, and claudeAgent", () => {
    const antigravityCached = makeProvider(ANTIGRAVITY_DRIVER, {
      auth: { status: "authenticated", email: "user@example.com" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [{ id: "gemini-session", kind: "session", label: "Session", usedPercent: 30 }],
      },
    });
    const antigravityFallback = makeProvider(ANTIGRAVITY_DRIVER, { auth: { status: "unknown" } });
    for (const usageAccess of [undefined, "denied"] as const) {
      const hydrated = hydrateCachedProvider({
        cachedProvider: antigravityCached,
        fallbackProvider: antigravityFallback,
        usageAccess,
      });
      assert.isUndefined(hydrated.usageLimits);
      assert.isUndefined(hydrated.auth.email);
    }
    const antigravityAllowed = hydrateCachedProvider({
      cachedProvider: antigravityCached,
      fallbackProvider: antigravityFallback,
      usageAccess: "allowed",
    });
    assert.deepStrictEqual(antigravityAllowed.usageLimits, antigravityCached.usageLimits);
    assert.strictEqual(antigravityAllowed.auth.email, "user@example.com");

    const antigravityNeedsAccess = makeProvider(ANTIGRAVITY_DRIVER, {
      auth: { status: "authenticated", email: "user@example.com" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [],
        needsUsageAccess: true,
      },
    });
    const antigravityNeedsHydrated = hydrateCachedProvider({
      cachedProvider: antigravityNeedsAccess,
      fallbackProvider: antigravityFallback,
      usageAccess: "denied",
    });
    assert.deepStrictEqual(
      antigravityNeedsHydrated.usageLimits,
      antigravityNeedsAccess.usageLimits,
    );
    assert.isUndefined(antigravityNeedsHydrated.auth.email);

    const opencodeCached = makeProvider(OPENCODE_DRIVER, {
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [{ id: "go_session", kind: "session", label: "Session", usedPercent: 20 }],
      },
    });
    const opencodeFallback = makeProvider(OPENCODE_DRIVER, { auth: { status: "unknown" } });
    for (const usageAccess of [undefined, "denied"] as const) {
      assert.isUndefined(
        hydrateCachedProvider({
          cachedProvider: opencodeCached,
          fallbackProvider: opencodeFallback,
          usageAccess,
        }).usageLimits,
      );
    }
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: opencodeCached,
        fallbackProvider: opencodeFallback,
        usageAccess: "allowed",
      }).usageLimits,
      opencodeCached.usageLimits,
    );

    const claudeCached = makeProvider(CLAUDE_DRIVER, {
      auth: { status: "authenticated", email: "claude@example.com", workspaceId: "org-123" },
      usageLimits: {
        checkedAt: "2026-04-10T11:55:00.000Z",
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const claudeFallback = makeProvider(CLAUDE_DRIVER, { auth: { status: "unknown" } });
    for (const usageAccess of [undefined, "denied"] as const) {
      const hydrated = hydrateCachedProvider({
        cachedProvider: claudeCached,
        fallbackProvider: claudeFallback,
        usageAccess,
      });
      assert.strictEqual(hydrated.auth.email, "claude@example.com");
      assert.isUndefined(hydrated.auth.workspaceId);
      assert.deepStrictEqual(hydrated.usageLimits?.windows, claudeCached.usageLimits?.windows);
      assert.isUndefined(hydrated.usageLimits?.resetCredits);
    }
    const claudeAllowed = hydrateCachedProvider({
      cachedProvider: claudeCached,
      fallbackProvider: claudeFallback,
      usageAccess: "allowed",
    });
    assert.strictEqual(claudeAllowed.auth.workspaceId, "org-123");
    assert.deepStrictEqual(claudeAllowed.usageLimits?.resetCredits, { availableCount: 2 });
  });
});
