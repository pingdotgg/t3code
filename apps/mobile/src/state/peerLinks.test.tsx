import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

function makePresentation(
  environmentId: EnvironmentId,
  label: string,
  options: {
    phase?: EnvironmentPresentation["connection"]["phase"];
    error?: string | null;
    traceId?: string | null;
    peerLinks?: boolean;
  } = {},
): EnvironmentPresentation {
  return {
    entry: {
      target: {
        _tag: "RelayConnectionTarget",
        environmentId,
        label,
      },
      enabled: true,
    } as unknown as EnvironmentPresentation["entry"],
    connection: {
      phase: options.phase ?? "connected",
      error: options.error ?? null,
      traceId: options.traceId ?? null,
    },
    serverConfig:
      options.peerLinks === undefined
        ? null
        : ({
            environment: {
              capabilities: { peerLinks: options.peerLinks },
            },
            settings: {
              linkedEnvironmentsEnabled: options.peerLinks,
            },
          } as unknown as EnvironmentPresentation["serverConfig"]),
    refusedRouteIds: [],
  };
}

const mocks = vi.hoisted(() => ({
  presentations: null as unknown as Atom.Writable<Map<EnvironmentId, EnvironmentPresentation>>,
  identities: null as unknown as Atom.Writable<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >,
  connectedIds: null as unknown as Atom.Writable<ReadonlyArray<EnvironmentId>>,
  presentationByEnv: null as unknown as (
    id: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>,
  catalog: null as unknown as Atom.Writable<{ isReady: boolean; entries: Map<unknown, unknown> }>,
  network: null as unknown as Atom.Writable<"online">,
  refreshNamesLacking: vi.fn(),
  namesAtom: null as unknown as Atom.Writable<{
    links: Array<{ environmentId: EnvironmentId; label: string }>;
  }>,
  relayStateAtom: null as unknown as Atom.Writable<{
    environments: Map<unknown, unknown>;
    refreshing: boolean;
  }>,
}));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.catalog = Atom.make<{ isReady: boolean; entries: Map<unknown, unknown> }>({
    isReady: true,
    entries: new Map(),
  });
  mocks.network = Atom.make("online" as const);
  return {
    environmentCatalog: {
      catalogValueAtom: mocks.catalog,
      networkStatusValueAtom: mocks.network,
    },
  };
});
vi.mock("./presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.presentations = Atom.make(new Map<EnvironmentId, EnvironmentPresentation>());
  mocks.identities = Atom.make<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >([]);
  mocks.connectedIds = Atom.make<ReadonlyArray<EnvironmentId>>([]);
  mocks.presentationByEnv = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => get(mocks.presentations).get(id) ?? null),
  );
  return {
    environmentPresentations: {
      presentationsAtom: mocks.presentations,
      presentationAtom: mocks.presentationByEnv,
    },
    environmentIdentitiesAtom: mocks.identities,
    connectedEnvironmentIdsAtom: mocks.connectedIds,
  };
});
vi.mock("./relay", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.relayStateAtom = Atom.make<{ environments: Map<unknown, unknown>; refreshing: boolean }>({
    environments: new Map(),
    refreshing: false,
  });
  return {
    relayEnvironmentDiscovery: {
      stateValueAtom: mocks.relayStateAtom,
      refresh: {},
    },
  };
});
vi.mock("./use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));
vi.mock("@t3tools/client-runtime/state/peerLinks", async () => {
  const { Atom } = await import("effect/reactivity");
  mocks.namesAtom = Atom.make({
    links: [] as Array<{ environmentId: EnvironmentId; label: string }>,
  });
  return {
    createPeerLinkEnvironmentAtoms: () => ({
      names: () => mocks.namesAtom,
      list: () => mocks.namesAtom,
      refreshNamesLacking: mocks.refreshNamesLacking,
    }),
  };
});
vi.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) =>
    atom === null
      ? { data: null, error: null, isPending: false, refresh: () => {} }
      : {
          data: {
            links: [
              { environmentId: envB, label: "Host B" },
              { environmentId: envC, label: "Host C" },
            ],
          },
          error: null,
          isPending: false,
          refresh: () => {},
        },
}));

import { useLinkedEnvironments } from "./peerLinks";

function mountHook(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  let renders = 0;
  let latest: ReadonlyMap<EnvironmentId, string> = new Map();

  function Probe() {
    renders += 1;
    latest = useLinkedEnvironments(environmentId, wanted);
    return null;
  }

  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    );
  });

  return {
    get renders() {
      return renders;
    },
    get value() {
      return latest;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

describe("useLinkedEnvironments", () => {
  it("does not re-render null-environment readers when unrelated environments fail and retry with fresh traceIds", () => {
    const registry = AtomRegistry.make();
    const initial = new Map<EnvironmentId, EnvironmentPresentation>([
      [envA, makePresentation(envA, "Host A", { peerLinks: true })],
      [envB, makePresentation(envB, "Host B", { phase: "connected" })],
    ]);
    registry.set(mocks.presentations, initial);
    registry.set(mocks.identities, [
      { environmentId: envA, label: "Host A" },
      { environmentId: envB, label: "Host B" },
    ]);
    registry.set(mocks.connectedIds, [envA, envB]);

    using mounted = mountHook(registry, null);
    expect(mounted.renders).toBe(1);
    expect(mounted.value.size).toBe(0);

    for (let attempt = 1; attempt <= 5; attempt++) {
      act(() => {
        const next = new Map(registry.get(mocks.presentations));
        next.set(
          envB,
          makePresentation(envB, "Host B", {
            phase: "reconnecting",
            error: "T3 Code on Host B did not answer.",
            traceId: `trace-${attempt}`,
          }),
        );
        registry.set(mocks.presentations, next);
        registry.set(mocks.connectedIds, [envA]);
      });
    }

    expect(mounted.renders).toBe(1);
  });

  it("does not re-render active-environment readers on unrelated reconnect traceId churn", () => {
    const registry = AtomRegistry.make();
    mocks.refreshNamesLacking.mockReset();
    const initial = new Map<EnvironmentId, EnvironmentPresentation>([
      [envA, makePresentation(envA, "Host A", { peerLinks: true })],
      [envB, makePresentation(envB, "Host B", { phase: "reconnecting", traceId: "trace-0" })],
    ]);
    registry.set(mocks.presentations, initial);
    registry.set(mocks.identities, [
      { environmentId: envA, label: "Host A" },
      { environmentId: envB, label: "Host B" },
    ]);
    registry.set(mocks.connectedIds, [envA]);

    using mounted = mountHook(registry, envA);
    expect(mounted.renders).toBe(1);
    expect(mounted.value.get(envB)).toBe("Host B");
    expect(mounted.value.get(envC)).toBe("Host C");

    for (let attempt = 1; attempt <= 5; attempt++) {
      act(() => {
        const next = new Map(registry.get(mocks.presentations));
        next.set(
          envB,
          makePresentation(envB, "Host B", {
            phase: "reconnecting",
            error: "T3 Code on Host B did not answer.",
            traceId: `trace-${attempt}`,
          }),
        );
        registry.set(mocks.presentations, next);
      });
    }

    expect(mounted.renders).toBe(1);
  });

  it("refreshes linked names only for wanted peers that are not connected", () => {
    const registry = AtomRegistry.make();
    mocks.refreshNamesLacking.mockReset();
    const initial = new Map<EnvironmentId, EnvironmentPresentation>([
      [envA, makePresentation(envA, "Host A", { peerLinks: true })],
      [envB, makePresentation(envB, "Host B", { phase: "connected" })],
    ]);
    registry.set(mocks.presentations, initial);
    registry.set(mocks.identities, [
      { environmentId: envA, label: "Host A" },
      { environmentId: envB, label: "Host B" },
    ]);
    registry.set(mocks.connectedIds, [envA, envB]);

    using mounted = mountHook(registry, envA, [envB, envC]);
    expect(mounted.value.get(envB)).toBe("Host B");
    expect(mounted.value.get(envC)).toBe("Host C");
    expect(mocks.refreshNamesLacking).toHaveBeenCalledTimes(1);
    expect(mocks.refreshNamesLacking).toHaveBeenCalledWith(registry, envA, [envC]);
  });
});
