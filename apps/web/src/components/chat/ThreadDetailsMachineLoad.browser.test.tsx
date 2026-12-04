import { EnvironmentId, type HostResourcesSnapshot } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  phase: "connected",
  sample: null as unknown,
  resourcesReads: 0,
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
}));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentHostPressureAtom: state.hostPressureAtom,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: state.presentationsAtom,
    },
  };
});
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: () => state.resourcesAtom,
    },
  };
});
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      if (atom === state.resourcesAtom) {
        state.resourcesReads += 1;
        return state.sample === null
          ? { _tag: "Initial", waiting: true }
          : { _tag: "Success", value: state.sample, waiting: false };
      }
      if (atom === state.presentationsAtom) {
        const presentations = new Map([[environmentId, { connection: { phase: state.phase } }]]);
        return select ? select(presentations) : presentations;
      }
      if (atom === state.hostPressureAtom) return undefined;
      return { _tag: "Initial", waiting: false };
    },
  };
});

const GiB = 1024 ** 3;
const sample = (cpuUtilization: number) =>
  ({
    sampledAt: 1,
    cpuUtilization,
    cpuCount: 8,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 8 * GiB,
  }) as HostResourcesSnapshot;

describe("ThreadDetailsMachineLoad", () => {
  it("hides the sample held across a reconnect until a fresh one arrives", async () => {
    state.phase = "connected";
    state.sample = sample(0.42);
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("42%");

    state.phase = "backoff";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    // Reconnected, but the refresh has not answered yet: the query still holds the old sample.
    state.phase = "connected";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    state.sample = sample(0.17);
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("17%");
  });

  it("stops reading liveHostResources while the thread is hidden and resumes when visible", async () => {
    state.phase = "connected";
    state.sample = sample(0.42);
    state.resourcesReads = 0;
    await using screen = await render(
      <HiddenThreadContext value={true}>
        <ThreadDetailsMachineLoad environmentId={environmentId} />
      </HiddenThreadContext>,
    );
    expect(screen.container.textContent).toBe("");
    expect(state.resourcesReads).toBe(0);

    await screen.rerender(
      <HiddenThreadContext value={false}>
        <ThreadDetailsMachineLoad environmentId={environmentId} />
      </HiddenThreadContext>,
    );
    expect(screen.container.textContent).toContain("42%");
    const readsWhileVisible = state.resourcesReads;
    expect(readsWhileVisible).toBeGreaterThan(0);

    await screen.rerender(
      <HiddenThreadContext value={true}>
        <ThreadDetailsMachineLoad environmentId={environmentId} />
      </HiddenThreadContext>,
    );
    expect(screen.container.textContent).toBe("");
    expect(state.resourcesReads).toBe(readsWhileVisible);
  });

  it("stops reading liveHostResources when the document is hidden and resumes on visibilitychange", async () => {
    state.phase = "connected";
    state.sample = sample(0.35);
    state.resourcesReads = 0;
    let visibilityState: DocumentVisibilityState = "visible";
    const spy = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibilityState);
    try {
      await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
      expect(screen.container.textContent).toContain("35%");
      const readsWhileVisible = state.resourcesReads;
      expect(readsWhileVisible).toBeGreaterThan(0);

      visibilityState = "hidden";
      await act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(screen.container.textContent).toBe("");
      expect(state.resourcesReads).toBe(readsWhileVisible);

      visibilityState = "visible";
      await act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(screen.container.textContent).toContain("35%");
      expect(state.resourcesReads).toBeGreaterThan(readsWhileVisible);
    } finally {
      spy.mockRestore();
    }
  });
});
