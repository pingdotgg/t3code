import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const threadB = ThreadId.make("thread-b");

function makePresentation(
  environmentId: EnvironmentId,
  label: string,
  phase: EnvironmentPresentation["connection"]["phase"],
  traceId: string | null = null,
): EnvironmentPresentation {
  return {
    entry: {
      target: { _tag: "RelayConnectionTarget", environmentId, label },
      enabled: true,
    } as unknown as EnvironmentPresentation["entry"],
    connection: {
      phase,
      error: phase === "reconnecting" ? "Did not answer" : null,
      traceId,
    },
    serverConfig: {
      environment: { capabilities: { peerLinks: true } },
      settings: { linkedEnvironmentsEnabled: true },
    } as unknown as EnvironmentPresentation["serverConfig"],
    refusedRouteIds: [],
  };
}

const mocks = vi.hoisted(() => ({
  presentations: null as unknown as Atom.Writable<Map<EnvironmentId, EnvironmentPresentation>>,
  presentationByEnv: null as unknown as (
    id: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>,
  identities: null as unknown as Atom.Writable<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >,
  connectedIds: null as unknown as Atom.Writable<ReadonlyArray<EnvironmentId>>,
  catalog: null as unknown as Atom.Writable<{ isReady: boolean; entries: Map<unknown, unknown> }>,
  network: null as unknown as Atom.Writable<"online">,
  openThread: vi.fn(),
  openLinkedRead: vi.fn(),
}));

vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/catalog", async () => {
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
vi.mock("../../state/presentation", async () => {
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
vi.mock("../../state/peerLinks", () => ({
  useLinkedEnvironments: () => new Map([[envB, "Host B"]]),
}));
vi.mock("./useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => mocks.openThread,
  useOpenLinkedThreadRead: () => mocks.openLinkedRead,
}));

import { useOpenThreadLink } from "./useOpenThreadLink";

describe("useOpenThreadLink", () => {
  it("does not re-render when unrelated environments cycle reconnects and still reads live phase on tap", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const registry = AtomRegistry.make();
    registry.set(
      mocks.presentations,
      new Map([
        [envA, makePresentation(envA, "Host A", "connected")],
        [envB, makePresentation(envB, "Host B", "reconnecting", "trace-0")],
      ]),
    );
    registry.set(mocks.identities, [
      { environmentId: envA, label: "Host A" },
      { environmentId: envB, label: "Host B" },
    ]);
    registry.set(mocks.connectedIds, [envA]);
    mocks.openThread.mockReset();
    mocks.openLinkedRead.mockReset();

    const root = createRoot(document.createElement("div"));
    let renders = 0;
    let openLink!: ReturnType<typeof useOpenThreadLink>;

    function Probe() {
      renders += 1;
      openLink = useOpenThreadLink(envA);
      return null;
    }

    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe />
        </RegistryContext.Provider>,
      );
    });
    expect(renders).toBe(1);

    for (let attempt = 1; attempt <= 4; attempt++) {
      act(() => {
        const next = new Map(registry.get(mocks.presentations));
        next.set(envB, makePresentation(envB, "Host B", "reconnecting", `trace-${attempt}`));
        registry.set(mocks.presentations, next);
      });
    }
    expect(renders).toBe(1);

    // While envB is still disconnected, tapping opens read-only through envA.
    openLink({ environmentId: envB, threadId: threadB }, "Remote thread");
    expect(mocks.openLinkedRead).toHaveBeenCalledWith(
      { environmentId: envB, threadId: threadB },
      { viaEnvironmentId: envA, label: "Host B" },
      "Remote thread",
    );

    // Once envB connects, tapping opens directly without re-rendering the hook first.
    act(() => {
      const next = new Map(registry.get(mocks.presentations));
      next.set(envB, makePresentation(envB, "Host B", "connected"));
      registry.set(mocks.presentations, next);
    });
    expect(renders).toBe(1);

    openLink({ environmentId: envB, threadId: threadB }, "Remote thread");
    expect(mocks.openThread).toHaveBeenCalledWith({
      environmentId: String(envB),
      threadId: String(threadB),
    });

    act(() => root.unmount());
  });
});
