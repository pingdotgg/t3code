import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../connection/catalog";
import { relayEnvironmentDiscovery } from "./relay";
import {
  allEnvironmentShellsBootstrappedAtom,
  allReachableShellsLiveAtom,
  createAllEnvironmentProjectSnapshotsReadyAtom,
  environmentShell,
} from "./shell";

const LOCAL = EnvironmentId.make("local");
const REMOTE = EnvironmentId.make("remote");

function shellState(status: EnvironmentShellState["status"]): EnvironmentShellState {
  return {
    ...EMPTY_SHELL_STATE,
    status,
    snapshot:
      status === "empty"
        ? Option.none()
        : Option.some({
            schemaVersion: 1,
            snapshotSequence: 1,
            projects: [],
            threads: [],
            archivedThreads: [],
          }),
    error: Option.none(),
  };
}

function catalogState(environmentIds: readonly EnvironmentId[]): EnvironmentCatalogState {
  return {
    isReady: true,
    entries: new Map(
      environmentIds.map((environmentId) => [
        environmentId,
        {
          target:
            environmentId === LOCAL
              ? new PrimaryConnectionTarget({
                  environmentId,
                  label: environmentId,
                  httpBaseUrl: `https://${environmentId}.example.test`,
                  wsBaseUrl: `wss://${environmentId}.example.test`,
                })
              : new BearerConnectionTarget({
                  environmentId,
                  connectionId: environmentId,
                  label: environmentId,
                }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  };
}

function makeHarness(requiresPrimaryEnvironment = true) {
  const catalog = Atom.make<EnvironmentCatalogState>({ isReady: false, entries: new Map() });
  const shells = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState>(shellState("empty")),
  );
  const ready = createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: catalog,
    shellStateValueAtom: shells,
    requiresPrimaryEnvironment,
  });
  const registry = AtomRegistry.make();
  return { catalog, shells, ready, registry };
}

describe("project snapshot readiness", () => {
  it("waits for primary discovery even if a persisted remote is already live", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([REMOTE]));
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("allows a hosted client to load projects without a primary environment", () => {
    const { catalog, shells, ready, registry } = makeHarness(false);
    registry.set(catalog, catalogState([REMOTE]));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });

  it("waits for live snapshots through offline startup and reconnect", () => {
    const { catalog, shells, ready, registry } = makeHarness();
    registry.set(catalog, catalogState([LOCAL, REMOTE]));
    registry.set(shells(LOCAL), shellState("live"));
    expect(registry.get(ready)).toBe(false);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("synchronizing"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);

    registry.set(shells(REMOTE), shellState("cached"));
    expect(registry.get(ready)).toBe(false);
    registry.set(shells(REMOTE), shellState("live"));
    expect(registry.get(ready)).toBe(true);
    registry.dispose();
  });
});

describe("all environment shells bootstrapped", () => {
  const connectionState = (
    phase: SupervisorConnectionState["phase"],
  ): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
  });

  function bootstrapped(
    catalog: EnvironmentCatalogState,
    connections: Partial<Record<EnvironmentId, SupervisorConnectionState>> = {},
    live: readonly EnvironmentId[] = [],
  ): boolean {
    const registry = AtomRegistry.make({
      initialValues: [
        [environmentCatalog.catalogAtom, AsyncResult.success(catalog)],
        ...[...catalog.entries.keys()].flatMap((environmentId) => [
          [
            environmentCatalog.stateAtom(environmentId),
            AsyncResult.success(connections[environmentId] ?? AVAILABLE_CONNECTION_STATE),
          ] as const,
          [
            environmentShell.stateValueAtom(environmentId),
            shellState(live.includes(environmentId) ? "live" : "empty"),
          ] as const,
        ]),
      ],
    });
    try {
      return registry.get(allEnvironmentShellsBootstrappedAtom);
    } finally {
      registry.dispose();
    }
  }

  it("waits for the catalog, primary discovery and each environment's first connection state", () => {
    expect(bootstrapped({ isReady: false, entries: new Map() })).toBe(false);
    expect(bootstrapped(catalogState([REMOTE]), {}, [REMOTE])).toBe(false);
    expect(bootstrapped(catalogState([LOCAL, REMOTE]), {}, [LOCAL])).toBe(false);
    expect(
      bootstrapped(catalogState([LOCAL, REMOTE]), { [REMOTE]: connectionState("connecting") }, [
        LOCAL,
      ]),
    ).toBe(false);
    expect(
      bootstrapped(catalogState([LOCAL, REMOTE]), { [REMOTE]: connectionState("offline") }, [
        LOCAL,
      ]),
    ).toBe(true);
  });

  it("settles with no environments when no primary is expected", () => {
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => false } });
    try {
      expect(bootstrapped(catalogState([]))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("all reachable shells live", () => {
  const emptyDiscovery = Discovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE;

  it("settles with an empty catalog only when no primary is expected and discovery has settled", () => {
    const read = (
      catalog: EnvironmentCatalogState,
      discovery: Discovery.RelayEnvironmentDiscoveryState = emptyDiscovery,
    ) => {
      const registry = AtomRegistry.make({
        initialValues: [
          [environmentCatalog.catalogAtom, AsyncResult.success(catalog)],
          [relayEnvironmentDiscovery.stateAtom, AsyncResult.success(discovery)],
        ],
      });
      try {
        return registry.get(allReachableShellsLiveAtom);
      } finally {
        registry.dispose();
      }
    };

    expect(read(catalogState([]), { ...emptyDiscovery, listed: true })).toBe(false);
    vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => false } });
    try {
      expect(
        read({ isReady: false, entries: new Map() }, { ...emptyDiscovery, listed: true }),
      ).toBe(false);
      expect(read(catalogState([]), emptyDiscovery)).toBe(false);
      expect(
        read(catalogState([]), { ...emptyDiscovery, refreshing: true, relayGeneration: 0 }),
      ).toBe(false);
      expect(read(catalogState([]), { ...emptyDiscovery, relayGeneration: 0 })).toBe(true);
      expect(read(catalogState([]), { ...emptyDiscovery, listed: true })).toBe(true);
      expect(read(catalogState([]), { ...emptyDiscovery, offline: true })).toBe(true);
      expect(
        read(catalogState([]), {
          ...emptyDiscovery,
          error: Option.some(
            new ConnectionBlockedError({ reason: "configuration", detail: "relay unavailable" }),
          ),
        }),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
