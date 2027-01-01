import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  hostAnswered,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import {
  groupUpdates,
  groupUpdatesIn,
  holdUpdateGroupsForLaunch,
  MAX_GROUP_MS,
  pauseUpdateGroups,
  publishWaitingUpdates,
} from "./groupedUpdates.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
  selectLimitPresentations,
  type EnvironmentPresentationWithProviders,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type CachedRows, createFirstListReadAtom } from "./shell.ts";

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

describe("grouped environment updates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("updates a list of every environment once when they change together", () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    groupUpdatesIn(registry);
    const sources = Array.from({ length: 24 }, () => Atom.make(0));
    const grouped = sources.map((source) => groupUpdates(source));
    const total = Atom.make((get) => grouped.reduce((sum, atom) => sum + get(atom), 0));
    const seen: Array<number> = [];
    registry.subscribe(total, (value) => seen.push(value));
    registry.get(total);

    // A value that changes alone waits only for its turn.
    registry.set(sources[0]!, 1);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual([1]);

    for (const value of [1, 2, 3]) for (const source of sources) registry.set(source, value);
    // The device clock can move back while a group waits.
    vi.setSystemTime(0);
    vi.advanceTimersByTime(MAX_GROUP_MS);
    expect(seen).toEqual([1, 72]);

    // A reader that throws does not stop the groups after it.
    const stop = registry.subscribe(grouped[1]!, () => {
      throw new Error("reader");
    });
    registry.set(sources[1]!, 4);
    expect(() => vi.advanceTimersByTime(MAX_GROUP_MS)).toThrow("reader");
    stop();
    registry.set(sources[1]!, 3);
    vi.advanceTimersByTime(MAX_GROUP_MS);
    expect(registry.get(total)).toBe(72);
    seen.length = 0;

    // An action that decides from these values reads the latest ones.
    registry.set(sources[0]!, 4);
    publishWaitingUpdates();
    expect(registry.get(grouped[0]!)).toBe(4);
    registry.set(sources[0]!, 3);
    vi.advanceTimersByTime(MAX_GROUP_MS);
    seen.length = 0;

    // Android stops timers in the background: what waits publishes, and later changes do not wait.
    registry.set(sources[0]!, 4);
    pauseUpdateGroups(true);
    expect(seen).toEqual([73]);
    registry.set(sources[0]!, 5);
    expect(seen).toEqual([73, 74]);
    pauseUpdateGroups(false);
    registry.dispose();
  });

  it("gives a launch's first frame every machine's rows, with what can hide them, in one update", async () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    groupUpdatesIn(registry);
    const rows = Atom.family((_id: EnvironmentId) => Atom.make<CachedRows>("unread"));
    const configs = Atom.family((_id: EnvironmentId) => Atom.make("unread"));
    const catalogValueAtom = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [FIRST, entry(FIRST)],
        [SECOND, entry(SECOND)],
      ]),
    });
    const grouped = [FIRST, SECOND].map((id) => [
      groupUpdates(rows(id)),
      groupUpdates(configs(id)),
    ]);
    const list = Atom.make((get) =>
      grouped
        .flat()
        .map((atom) => get(atom))
        .join(),
    );
    const seen: Array<string> = [];
    registry.subscribe(list, (value) => seen.push(value));
    registry.get(list);
    // A link can open a thread of a machine this client does not have: its rows are never read.
    registry.subscribe(groupUpdates(rows(EnvironmentId.make("unknown"))), () => {});
    const firstFrameShown = holdUpdateGroupsForLaunch(
      registry,
      createFirstListReadAtom({
        catalogValueAtom,
        cachedRowsAtom: rows,
        configCacheReadAtom: Atom.family((id: EnvironmentId) =>
          Atom.make((get) => get(configs(id)) !== "unread"),
        ),
      }),
    );

    registry.set(rows(FIRST), "tagged");
    registry.set(rows(SECOND), "read");
    await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
    expect(seen).toEqual([]);
    // No timer runs between the last read and the first render, so none may be needed.
    registry.set(configs(FIRST), "hides private");
    await Promise.resolve();
    expect(seen).toEqual(["tagged,hides private,read,unread"]);

    // What comes before the first frame is shown does not redraw it.
    registry.set(configs(SECOND), "hides nothing");
    await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
    expect(seen).toHaveLength(1);
    firstFrameShown();
    expect(seen.slice(1)).toEqual(["tagged,hides private,read,hides nothing"]);

    // From then on a change waits no longer than any other group, whatever is still unread.
    await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
    registry.set(rows(SECOND), "tagged");
    await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
    expect(seen).toHaveLength(3);
    registry.dispose();
  });

  it("does not hold fresh environments back for the values that change with them", () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    groupUpdatesIn(registry);
    const shells = Array.from({ length: 3 }, () => Atom.make("cached"));
    const noise = Atom.make(0);
    const grouped = shells.map((shell) =>
      groupUpdates(shell, {
        upToDate: (state) => state !== "cached",
        behind: Atom.make((get) => get(shell) === "cached"),
      }),
    );
    const list = Atom.make((get) => grouped.map((shell) => get(shell)).join());
    const seen: Array<string> = [];
    registry.subscribe(list, (value) => seen.push(value));
    registry.subscribe(groupUpdates(noise), () => {});
    registry.get(list);
    registry.set(noise, -1);
    publishWaitingUpdates();
    vi.advanceTimersByTime(1);

    // Connections report something all the time while the first environments come up to date.
    const report = (ms: number) => {
      for (let passed = 0; passed < ms; passed += 10) {
        registry.update(noise, (count) => count + 1);
        vi.advanceTimersByTime(10);
      }
    };
    registry.set(shells[0]!, "live");
    report(20);
    registry.set(shells[1]!, "live");
    report(40);
    expect(seen).toEqual(["live,live,cached"]);

    // Once they are, their changes share the longer groups again.
    registry.set(shells[0]!, "live again");
    report(100);
    expect(seen).toHaveLength(1);
    vi.advanceTimersByTime(MAX_GROUP_MS);
    expect(seen.at(-1)).toBe("live again,live,cached");

    // The last one shows on the next turn, since no other can join it.
    vi.advanceTimersByTime(MAX_GROUP_MS);
    registry.set(noise, 0);
    registry.set(shells[2]!, "live");
    vi.advanceTimersByTime(1);
    expect(seen.at(-1)).toBe("live again,live,live");
    registry.dispose();
  });
});

describe("rows of machines that came up to date", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("do not wait for a machine that is switched off, fails or is removed", async () => {
    vi.useFakeTimers();
    const connecting = (stage: "preparing" | "opening"): SupervisorConnectionState => ({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connecting",
      stage,
    });
    const machine = () => {
      const connection = Atom.make(connecting("opening"));
      const shell = Atom.make("synchronizing");
      const rows = groupUpdates(shell, {
        upToDate: (status) => status === "live",
        behind: Atom.make((get) => hostAnswered(get(connection)) && get(shell) !== "live"),
      });
      return { connection, shell, rows };
    };
    for (const [end, waits] of [
      ["answers", true],
      ["off", false],
      ["fails", false],
      ["removed", false],
    ] as const) {
      const registry = AtomRegistry.make();
      groupUpdatesIn(registry);
      const [fresh, other, noise] = [machine(), machine(), Atom.make(0)];
      if (end === "off") registry.set(other.connection, connecting("preparing"));
      const seen: Array<string> = [];
      registry.subscribe(fresh.rows, (value) => seen.push(value));
      registry.subscribe(groupUpdates(noise), () => {});
      registry.get(fresh.rows);
      const remove = registry.subscribe(other.rows, () => {});
      registry.get(other.rows);
      // A group was just shown, so that the next one waits.
      registry.set(noise, 1);
      publishWaitingUpdates();
      vi.advanceTimersByTime(1);

      registry.set(fresh.shell, "live");
      if (end === "fails") {
        registry.set(other.connection, { ...AVAILABLE_CONNECTION_STATE, phase: "backoff" });
      }
      if (end === "removed") remove();
      await vi.advanceTimersByTimeAsync(5);
      expect(seen, end).toEqual(waits ? [] : ["live"]);
      await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
      expect(seen, end).toEqual(["live"]);
      registry.dispose();
      await vi.advanceTimersByTimeAsync(MAX_GROUP_MS);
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
