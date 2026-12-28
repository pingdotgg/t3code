import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  isExpectedOffline,
  reuseProvidersIgnoringCheckedAt,
  reuseUsageLimitSourcesIgnoringCheckedAt,
  stripPresentationHostPressure,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(
  environmentId: EnvironmentId,
  label = environmentId as string,
): ConnectionCatalogEntry {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: {}, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("tracks loaded configs across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      h.registry.set(h.configs(FIRST), null);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config());
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config());
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("presentations with providers", () => {
  it("leaves out disabled connections until they are re-enabled", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersAtom;
    const withSecond = (enabled: boolean): EnvironmentCatalogState => ({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, { ...entry(SECOND), enabled }],
      ]),
    });
    const stop = h.registry.subscribe(atom, () => {});
    try {
      h.registry.set(h.configs(SECOND), config("/second"));
      h.registry.set(h.catalog, withSecond(false));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST]);
      expect(h.registry.get(h.full.presentationsAtom).has(SECOND)).toBe(true);
      h.registry.set(h.catalog, withSecond(true));
      expect([...h.registry.get(atom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(atom).get(SECOND)?.serverConfig?.cwd).toBe("/second");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("orders pinned environments first and re-emits when pin state changes", () => {
    const h = harness();
    const stopPresentations = h.registry.subscribe(h.full.presentationsAtom, () => {});
    const stopSummaries = h.registry.subscribe(h.environmentsAtom, () => {});
    try {
      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [FIRST, false],
        [SECOND, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, { ...entry(SECOND), pinned: true }],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.identitiesAtom).map((item) => item.environmentId)).toEqual([
        SECOND,
        FIRST,
      ]);
      expect(
        h.registry.get(h.environmentsAtom).map((env) => [env.environmentId, env.isPinned]),
      ).toEqual([
        [SECOND, true],
        [FIRST, false],
      ]);

      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST)],
          [SECOND, entry(SECOND)],
        ]),
      });

      expect([...h.registry.get(h.full.presentationsAtom).keys()]).toEqual([FIRST, SECOND]);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST, SECOND]);
    } finally {
      stopPresentations();
      stopSummaries();
      h.registry.dispose();
    }
  });
});

describe("connection subscriptions", () => {
  it("does not notify connection readers when only the server config changes", () => {
    const h = harness();
    const atom = h.full.connectionAtom(FIRST);
    let notifications = 0;
    const stop = h.registry.subscribe(atom, () => {
      notifications += 1;
    });
    try {
      const connection = h.registry.get(atom);
      h.registry.set(h.configs(FIRST), config("/elsewhere"));
      expect(h.registry.get(h.full.presentationAtom(FIRST))?.serverConfig?.cwd).toBe("/elsewhere");
      expect(h.registry.get(atom)).toBe(connection);
      expect(notifications).toBe(0);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("shared presentation helpers", () => {
  it("strips volatile hostPressure while preserving prior identity when nothing else changed", () => {
    const base = config("/repo");
    const sample1 = { ...base, hostPressure: { cpu: "warn" } } as unknown as ServerConfig;
    const sample2 = { ...base, hostPressure: { cpu: "high" } } as unknown as ServerConfig;
    const first = stripPresentationHostPressure(sample1, null);
    expect(first).not.toBeNull();
    expect(Object.hasOwn(first!, "hostPressure")).toBe(false);
    expect(stripPresentationHostPressure(sample2, first)).toBe(first);
    expect(stripPresentationHostPressure(config("/other"), first)?.cwd).toBe("/other");
    expect(stripPresentationHostPressure(null, first)).toBeNull();
  });

  it("reuses provider references when only checkedAt fields change", () => {
    const models = [{ slug: "opus", name: "Opus" }];
    const windows = [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }];
    const makeProvider = (instanceId: string, checkedAt: string, usedPercent = 10) =>
      ({
        instanceId,
        status: "ready",
        checkedAt,
        models,
        usageLimits: {
          checkedAt,
          windows: usedPercent === 10 ? windows : [{ ...windows[0]!, usedPercent }],
        },
        versionAdvisory: { status: "current", checkedAt },
      }) as unknown as ServerProvider;
    const previous = [makeProvider("claude", "t0"), makeProvider("codex", "t0")];
    const stampsOnly = [makeProvider("claude", "t1"), makeProvider("codex", "t1")];
    expect(reuseProvidersIgnoringCheckedAt(previous, stampsOnly)).toBe(previous);

    const changedLimit = [makeProvider("claude", "t2", 45), makeProvider("codex", "t2")];
    const merged = reuseProvidersIgnoringCheckedAt(previous, changedLimit);
    expect(merged).not.toBe(previous);
    expect(merged[0]).toBe(changedLimit[0]);
    expect(merged[1]).toBe(previous[1]);
  });

  it("emits new provider references on lastRefreshFailedAt changes or crossing a window resetsAt", () => {
    const models = [{ slug: "opus", name: "Opus" }];
    const resetsAt = "2026-09-03T12:00:00.000Z";
    const windows = [
      { id: "session", kind: "session", label: "Session", usedPercent: 50, resetsAt },
    ];
    const makeProvider = (checkedAt: string, lastRefreshFailedAt?: string): ServerProvider =>
      ({
        instanceId: "claude",
        status: "ready",
        checkedAt,
        models,
        usageLimits: {
          checkedAt,
          windows,
          ...(lastRefreshFailedAt === undefined ? {} : { lastRefreshFailedAt }),
        },
        versionAdvisory: { status: "current", checkedAt },
      }) as unknown as ServerProvider;

    const initial = [makeProvider("2026-09-03T11:00:00.000Z")];
    const stillBeforeReset = [makeProvider("2026-09-03T11:10:00.000Z")];
    expect(reuseProvidersIgnoringCheckedAt(initial, stillBeforeReset)).toBe(initial);

    // Drift >= 15m refreshes the held checkedAt so offline stale-age notices never drift by hours.
    const driftedBeforeReset = [makeProvider("2026-09-03T11:15:00.000Z")];
    expect(reuseProvidersIgnoringCheckedAt(initial, driftedBeforeReset)).not.toBe(initial);

    const failed = [makeProvider("2026-09-03T11:00:00.000Z", "2026-09-03T11:35:00.000Z")];
    const afterFailure = reuseProvidersIgnoringCheckedAt(initial, failed);
    expect(afterFailure).not.toBe(initial);
    expect(afterFailure[0]).toBe(failed[0]);

    const recovered = [makeProvider("2026-09-03T11:40:00.000Z")];
    const afterRecovery = reuseProvidersIgnoringCheckedAt(afterFailure, recovered);
    expect(afterRecovery).not.toBe(afterFailure);
    expect(afterRecovery[0]).toBe(recovered[0]);

    const crossedReset = [makeProvider("2026-09-03T12:01:00.000Z")];
    const afterReset = reuseProvidersIgnoringCheckedAt(afterRecovery, crossedReset);
    expect(afterReset).not.toBe(afterRecovery);
    expect(afterReset[0]).toBe(crossedReset[0]);

    const postResetChurn = [makeProvider("2026-09-03T12:06:00.000Z")];
    expect(reuseProvidersIgnoringCheckedAt(afterReset, postResetChurn)).toBe(afterReset);
  });

  it("preserves usageLimitSources references on checkedAt-only churn and updates on failure or reset crossing", () => {
    const resetsAt = "2026-09-03T12:00:00.000Z";
    const windows = [
      { id: "session", kind: "session", label: "Session", usedPercent: 25, resetsAt },
    ];
    const makeSources = (
      checkedAt: string,
      lastRefreshFailedAt?: string,
    ): UsageLimitSourceSnapshots =>
      [
        {
          id: "hub-1",
          kind: "cliproxy",
          label: "Hub",
          checkedAt,
          accounts: [
            {
              id: "acct-1",
              driver: "claudeAgent",
              email: "a@example.com",
              usageLimits: {
                checkedAt,
                windows,
                ...(lastRefreshFailedAt === undefined ? {} : { lastRefreshFailedAt }),
              },
            },
          ],
        },
      ] as unknown as UsageLimitSourceSnapshots;

    const initial = makeSources("2026-09-03T11:00:00.000Z");
    const stampsOnly = makeSources("2026-09-03T11:10:00.000Z");
    expect(reuseUsageLimitSourcesIgnoringCheckedAt(initial, stampsOnly)).toBe(initial);

    const drifted = makeSources("2026-09-03T11:15:00.000Z");
    expect(reuseUsageLimitSourcesIgnoringCheckedAt(initial, drifted)).not.toBe(initial);

    const failed = makeSources("2026-09-03T11:00:00.000Z", "2026-09-03T11:20:00.000Z");
    const afterFailure = reuseUsageLimitSourcesIgnoringCheckedAt(initial, failed);
    expect(afterFailure).not.toBe(initial);
    expect(afterFailure?.[0]).toBe(failed[0]);

    const recovered = makeSources("2026-09-03T11:25:00.000Z");
    const afterRecovery = reuseUsageLimitSourcesIgnoringCheckedAt(afterFailure, recovered);
    expect(afterRecovery).not.toBe(afterFailure);
    expect(afterRecovery?.[0]).toBe(recovered[0]);

    const crossedReset = makeSources("2026-09-03T12:02:00.000Z");
    const afterReset = reuseUsageLimitSourcesIgnoringCheckedAt(afterRecovery, crossedReset);
    expect(afterReset).not.toBe(afterRecovery);
    expect(afterReset?.[0]).toBe(crossedReset[0]);
  });

  it("stabilizes presentationsWithProvidersIgnoringCheckedAtAtom across checkedAt churn while propagating failures and reset crossings", () => {
    const h = harness();
    const atom = h.full.presentationsWithProvidersIgnoringCheckedAtAtom;
    const resetsAt = "2026-09-03T12:00:00.000Z";
    const models = [{ slug: "opus", name: "Opus" }];
    const providerWindows = [
      { id: "five_hour", kind: "session", label: "Session", usedPercent: 40, resetsAt },
    ];
    const sourceWindows = [
      { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20, resetsAt },
    ];
    const baseEnvironment = { capabilities: {}, platform: { machine: "desktop" } };
    const makeServerConfig = (input: {
      readonly providerCheckedAt: string;
      readonly providerFailedAt?: string;
      readonly sourceCheckedAt: string;
      readonly sourceFailedAt?: string;
    }): ServerConfig =>
      ({
        cwd: "/workspace",
        environment: baseEnvironment,
        providers: [
          {
            instanceId: "claude",
            status: "ready",
            checkedAt: input.providerCheckedAt,
            models,
            usageLimits: {
              checkedAt: input.providerCheckedAt,
              windows: providerWindows,
              ...(input.providerFailedAt === undefined
                ? {}
                : { lastRefreshFailedAt: input.providerFailedAt }),
            },
          },
        ],
        usageLimitSources: [
          {
            id: "hub-1",
            kind: "cliproxy",
            label: "Hub",
            checkedAt: input.sourceCheckedAt,
            accounts: [
              {
                id: "acct-1",
                driver: "codex",
                usageLimits: {
                  checkedAt: input.sourceCheckedAt,
                  windows: sourceWindows,
                  ...(input.sourceFailedAt === undefined
                    ? {}
                    : { lastRefreshFailedAt: input.sourceFailedAt }),
                },
              },
            ],
          },
        ],
      }) as unknown as ServerConfig;

    let notifications = 0;
    const stop = h.registry.subscribe(atom, () => {
      notifications += 1;
    });
    try {
      h.registry.set(
        h.configs(FIRST),
        makeServerConfig({
          providerCheckedAt: "2026-09-03T11:00:00.000Z",
          sourceCheckedAt: "2026-09-03T11:00:00.000Z",
        }),
      );
      const initial = h.registry.get(atom);
      notifications = 0;

      // checkedAt-only churn on both providers and usageLimitSources preserves exact references.
      h.registry.set(
        h.configs(FIRST),
        makeServerConfig({
          providerCheckedAt: "2026-09-03T11:10:00.000Z",
          sourceCheckedAt: "2026-09-03T11:10:00.000Z",
        }),
      );
      expect(h.registry.get(atom)).toBe(initial);
      expect(notifications).toBe(0);

      // Adding lastRefreshFailedAt on a provider emits a new reference.
      h.registry.set(
        h.configs(FIRST),
        makeServerConfig({
          providerCheckedAt: "2026-09-03T11:10:00.000Z",
          providerFailedAt: "2026-09-03T11:15:00.000Z",
          sourceCheckedAt: "2026-09-03T11:15:00.000Z",
        }),
      );
      const afterProviderFailure = h.registry.get(atom);
      expect(afterProviderFailure).not.toBe(initial);
      expect(
        afterProviderFailure.get(FIRST)?.serverConfig?.providers[0]?.usageLimits
          ?.lastRefreshFailedAt,
      ).toBe("2026-09-03T11:15:00.000Z");
      expect(notifications).toBe(1);

      // Clearing lastRefreshFailedAt emits a new reference.
      h.registry.set(
        h.configs(FIRST),
        makeServerConfig({
          providerCheckedAt: "2026-09-03T11:20:00.000Z",
          sourceCheckedAt: "2026-09-03T11:20:00.000Z",
        }),
      );
      const afterRecovery = h.registry.get(atom);
      expect(afterRecovery).not.toBe(afterProviderFailure);
      expect(
        afterRecovery.get(FIRST)?.serverConfig?.providers[0]?.usageLimits?.lastRefreshFailedAt,
      ).toBeUndefined();
      expect(notifications).toBe(2);

      // Crossing resetsAt on a hub source account emits a new reference with the newer checkedAt.
      h.registry.set(
        h.configs(FIRST),
        makeServerConfig({
          providerCheckedAt: "2026-09-03T11:25:00.000Z",
          sourceCheckedAt: "2026-09-03T12:01:00.000Z",
        }),
      );
      const afterSourceResetCrossing = h.registry.get(atom);
      expect(afterSourceResetCrossing).not.toBe(afterRecovery);
      expect(
        afterSourceResetCrossing.get(FIRST)?.serverConfig?.usageLimitSources?.[0]?.accounts[0]
          ?.usageLimits.checkedAt,
      ).toBe("2026-09-03T12:01:00.000Z");
      expect(notifications).toBe(3);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("identifies expected-offline non-always-on machines cleanly", () => {
    const laptop = {
      environment: { alwaysOn: false, capabilities: {}, platform: { machine: "desktop" } },
    } as unknown as ServerConfig;
    expect(
      isExpectedOffline({
        connection: { phase: "connecting", error: null, traceId: null },
        serverConfig: laptop,
      }),
    ).toBe(true);
    expect(
      isExpectedOffline({
        connection: { phase: "reconnecting", error: null, traceId: null, awaitingApproval: true },
        serverConfig: laptop,
      }),
    ).toBe(false);
    expect(
      isExpectedOffline({
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: laptop,
      }),
    ).toBe(false);
  });
});
