import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";

import {
  hydrateCachedProvider,
  isCachedProviderCorrelated,
  orderProviderSnapshots,
} from "./providerStatusCache.ts";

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

  it("does not resurrect cached custom models that settings no longer declare", () => {
    const builtIn = {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: emptyCapabilities,
    } as const;
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      models: [
        builtIn,
        {
          slug: "removed-custom",
          name: "removed-custom",
          isCustom: true,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const fallbackCodex = makeProvider(CODEX_DRIVER, { models: [builtIn] });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: fallbackCodex,
      }).models,
      [builtIn],
    );
  });

  it("restores account and model labels without restoring funding from disk", () => {
    const model = {
      slug: "legacy",
      name: "Legacy",
      isCustom: false,
      capabilities: null,
      funding: "included" as const,
    };
    const restored = hydrateCachedProvider({
      fallbackProvider: makeProvider(CODEX_DRIVER),
      cachedProvider: makeProvider(CODEX_DRIVER, {
        auth: { status: "authenticated", funding: "included" },
        models: [model],
      }),
    });
    assert.notEqual(restored.auth.funding, "included");
    assert.notEqual(
      restored.models.find((entry) => entry.slug === model.slug)?.funding,
      "included",
    );
  });

  it("restores usage after a failed read only for a confirmed login, never a shared workspace", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const accountReadAt = "2026-04-10T23:52:00.000Z";
    const limits = {
      accountKey: "login-a",
      accountReadAt,
      checkedAt: "2026-04-10T23:59:00.000Z",
      usageAllowed: false,
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 100,
          observedAt: accountReadAt,
        },
      ],
    } as const;
    for (const [driver, accountKey, verified] of [
      [claude, "login-a", true],
      [claude, "login-b", false],
      [claude, undefined, false],
      [CODEX_DRIVER, "login-a", false],
    ] as const) {
      const failed = {
        checkedAt: "2026-04-11T00:00:00.000Z",
        windows: [],
        ...(accountKey && { accountKey }),
        unavailable: { reason: "probeFailed" },
      } as const;
      const restored = hydrateCachedProvider({
        cachedProvider: makeProvider(driver, { usageLimits: limits }),
        fallbackProvider: makeProvider(driver, { usageLimits: failed }),
      });
      assert.deepStrictEqual(restored.usageLimits, verified ? limits : failed);
    }
  });

  it("never assigns a cached browser account to a verified setup token", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const credentialFingerprint = "provisional:" + "a".repeat(64);
    const cachedProvider = makeProvider(driver, {
      usageLimits: {
        accountKey: "browser",
        credentialFingerprint,
        checkedAt: "2026-04-10T23:59:00.000Z",
        streamOnly: true,
        windows: [],
      },
    });
    const restored = hydrateCachedProvider({
      cachedProvider,
      fallbackProvider: makeProvider(driver, { auth: { status: "unknown" } }),
      confirmedFingerprint: credentialFingerprint,
    });
    assert.isUndefined(restored.usageLimits);
  });

  it("combines sparse readings and overage events with the matching login until a full read", () => {
    const driver = ProviderDriverKind.make("claudeAgent");
    const checkedAt = "2026-04-11T00:00:00.000Z";
    const next = "2026-04-11T00:01:00.000Z";
    const earlier = "2026-04-10T23:50:00.000Z";
    const weekly = {
      id: "seven_day",
      kind: "weekly",
      label: "Week",
      usedPercent: 32,
      observedAt: checkedAt,
    } as const;
    const session = {
      id: "five_hour",
      kind: "session",
      label: "Session",
      usedPercent: 10,
      observedAt: next,
    } as const;
    const saved = {
      accountKey: "login",
      checkedAt,
      windows: [weekly],
      streamOnly: true,
      overage: { enabled: false },
      overageObservedAt: checkedAt,
    } as const;
    const cachedProvider = makeProvider(driver, { usageLimits: saved });
    const restore = (usageLimits: ServerProvider["usageLimits"]) =>
      hydrateCachedProvider({
        cachedProvider,
        fallbackProvider: makeProvider(driver, { usageLimits }),
      }).usageLimits;
    const failed = {
      accountKey: "login",
      checkedAt: next,
      windows: [],
      unavailable: { reason: "probeFailed" },
    } as const;
    assert.deepStrictEqual(
      restore({
        ...failed,
        overage: { inUse: true },
        overageObservedAt: next,
      }),
      { ...saved, checkedAt: next, overage: { inUse: true }, overageObservedAt: next },
    );
    assert.deepStrictEqual(
      restore({
        ...saved,
        checkedAt: earlier,
        windows: [{ ...weekly, usedPercent: 9, observedAt: earlier }],
        overage: { enabled: true },
        overageObservedAt: earlier,
      }),
      saved,
    );
    assert.deepStrictEqual(
      restore({
        accountKey: "login",
        checkedAt: next,
        windows: [session],
        streamOnly: true,
        credits: { unlimited: false },
        creditsObservedAt: next,
        usageAllowed: false,
      }),
      {
        ...saved,
        checkedAt: next,
        windows: [session, weekly],
        credits: { unlimited: false },
        creditsObservedAt: next,
        usageAllowed: false,
      },
    );
    const full = { accountKey: "login", checkedAt: next, windows: [session] };
    assert.deepStrictEqual(restore(full), full);
  });

  it("ignores stale cached enabled state when the provider is now disabled", () => {
    const cachedCodex = makeProvider(CODEX_DRIVER, {
      checkedAt: "2026-04-10T12:00:00.000Z",
      message: "Cached ready status",
    });
    const disabledFallback = makeProvider(CODEX_DRIVER, {
      enabled: false,
      installed: false,
      version: null,
      status: "disabled",
      auth: { status: "unknown" },
      message: "Codex is disabled in T3.CodeShip settings.",
    });

    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: cachedCodex,
        fallbackProvider: disabledFallback,
      }),
      disabledFallback,
    );
  });

  it("rejects cached snapshots that are not correlated to the fallback instance", () => {
    const fallbackCodex = makeProvider(CODEX_DRIVER, {
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
    });
    const legacyCachedCodex = {
      provider: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-10T12:00:00.000Z",
      models: [
        {
          slug: "cached-legacy-model",
          name: "Cached Legacy Model",
          isCustom: false,
          capabilities: emptyCapabilities,
        },
      ],
      slashCommands: [],
      skills: [],
    } as unknown as ServerProvider;
    const mismatchedCachedCodex = makeProvider(CODEX_DRIVER, {
      instanceId: ProviderInstanceId.make("codex_personal"),
    });

    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: legacyCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
    assert.strictEqual(
      isCachedProviderCorrelated({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      false,
    );
    assert.deepStrictEqual(
      hydrateCachedProvider({
        cachedProvider: mismatchedCachedCodex,
        fallbackProvider: fallbackCodex,
      }),
      fallbackCodex,
    );
  });

  it("orders all built-in drivers deterministically", () => {
    const ordered = orderProviderSnapshots(
      [
        "acpRegistry",
        "fx",
        "pi",
        "muse",
        "antigravity",
        "opencode",
        "grok",
        "cursor",
        "claudeAgent",
        "codex",
      ].map((driver) => makeProvider(ProviderDriverKind.make(driver))),
    );
    assert.deepStrictEqual(
      ordered.map((entry) => entry.driver),
      [
        "codex",
        "claudeAgent",
        "cursor",
        "grok",
        "opencode",
        "antigravity",
        "muse",
        "pi",
        "fx",
        "acpRegistry",
      ],
    );
  });
});
