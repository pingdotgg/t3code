import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderDriverKind, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  selectLimitPresentations,
  type EnvironmentPresentationWithProviders,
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

describe("selectLimitPresentations", () => {
  const limitPresentation = (phase: string, withConfig = true) =>
    ({
      connection: { phase },
      serverConfig: withConfig
        ? {
            providers: [{ driver: "claudeAgent" }, { driver: "codex" }],
            usageLimitSources: [
              { accounts: [{ driver: "claudeAgent" }] },
              { accounts: [{ driver: "codex" }] },
            ],
          }
        : null,
    }) as unknown as EnvironmentPresentationWithProviders;

  it("keeps connected environments and drops disconnected ones with their sources", () => {
    const selected = selectLimitPresentations(
      new Map([
        [FIRST, limitPresentation("connected")],
        [SECOND, limitPresentation("disconnected")],
      ]),
      null,
    );
    expect([...selected.keys()]).toEqual([FIRST]);
    expect(selected.get(FIRST)?.serverConfig?.usageLimitSources).toHaveLength(2);
  });

  it("drops environments that are connecting or have no config yet", () => {
    const selected = selectLimitPresentations(
      new Map([
        [FIRST, limitPresentation("connecting")],
        [SECOND, limitPresentation("connected", false)],
      ]),
      null,
    );
    expect(selected.size).toBe(0);
  });

  it("still applies the environment selection", () => {
    const selected = selectLimitPresentations(
      new Map([
        [FIRST, limitPresentation("connected")],
        [SECOND, limitPresentation("connected")],
      ]),
      new Set([SECOND]),
    );
    expect([...selected.keys()]).toEqual([SECOND]);
  });

  it("still filters hidden drivers from providers and sources", () => {
    const selected = selectLimitPresentations(
      new Map([[FIRST, limitPresentation("connected")]]),
      null,
      new Set([ProviderDriverKind.make("codex")]),
    );
    const config = selected.get(FIRST)?.serverConfig;
    expect(config?.providers.map((provider) => provider.driver)).toEqual(["claudeAgent"]);
    expect(config?.usageLimitSources).toEqual([{ accounts: [{ driver: "claudeAgent" }] }]);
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
