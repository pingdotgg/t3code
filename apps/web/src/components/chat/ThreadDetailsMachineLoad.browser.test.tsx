import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostPressure,
  type HostResourcesSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  phase: "connected",
  sample: null as unknown,
  pressure: undefined as HostPressure | undefined,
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
        return state.sample === null
          ? { _tag: "Initial", waiting: true }
          : { _tag: "Success", value: state.sample, waiting: false };
      }
      if (atom === state.presentationsAtom) {
        const presentations = new Map([[environmentId, { connection: { phase: state.phase } }]]);
        return select ? select(presentations) : presentations;
      }
      if (atom === state.hostPressureAtom) {
        const pressures = state.pressure ? new Map([[environmentId, state.pressure]]) : new Map();
        return select ? select(pressures) : pressures;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    },
  };
});

const GiB = 1024 ** 3;
const setup = (
  overrides: Partial<HostResourcesSnapshot> = {},
  pressure: HostPressure | undefined = undefined,
) => {
  state.phase = "connected";
  state.pressure = pressure;
  state.sample = {
    sampledAt: 1,
    cpuUtilization: 0.42,
    cpuCount: 8,
    totalMemoryBytes: 16 * GiB,
    availableMemoryBytes: 8 * GiB,
    ...overrides,
  } as HostResourcesSnapshot;
};

describe("ThreadDetailsMachineLoad", () => {
  it("hides the sample held across a reconnect until a fresh one arrives", async () => {
    setup({ cpuUtilization: 0.42 });
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("42%");

    state.phase = "backoff";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    // Reconnected, but the refresh has not answered yet: the query still holds the old sample.
    state.phase = "connected";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    setup({ cpuUtilization: 0.17 });
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("17%");
  });

  it("shows used/total storage and multi-disk details in the Disk tooltip", async () => {
    setup({
      diskFreeBytes: 750 * GiB,
      diskTotalBytes: 1500 * GiB,
      disks: [
        { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB, isT3Storage: true },
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
      ],
    });
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("750 GB / 1.46 TB");

    const diskRow = screen.getByLabelText(/Disk:/);
    await userEvent.hover(diskRow);
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-slot='tooltip-popup']");
      expect(popup?.textContent).toContain("770 GB free across 2 disks");
      expect(popup?.textContent).toContain("/work");
      expect(popup?.textContent).toContain("/");
      expect(popup?.textContent).not.toContain("Where T3 Code keeps its data and worktrees");
    });
  });

  it("keeps host storage summary visible alongside severe disk pressure warnings", async () => {
    setup(
      {
        diskFreeBytes: 3 * GiB,
        diskTotalBytes: 100 * GiB,
        disks: [
          { mount: "/", freeBytes: 3 * GiB, totalBytes: 100 * GiB, isT3Storage: true },
          { mount: "/work", freeBytes: 500 * GiB, totalBytes: 1000 * GiB },
        ],
      },
      { ...CALM_HOST_PRESSURE, disk: "severe", diskFreeBytes: 3 * GiB },
    );
    await using screen = await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toContain("97.0 GB / 100 GB");

    const diskRow = screen.getByLabelText(/Disk:/);
    await userEvent.hover(diskRow);
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-slot='tooltip-popup']");
      expect(popup?.textContent).toContain("Almost out of disk space · 3.00 GB free");
      expect(popup?.textContent).toContain("Agents fail once the disk is full.");
      expect(popup?.textContent).toContain("503 GB free across 2 disks");
      expect(popup?.textContent).toContain("597 GB / 1.07 TB used (54%)");
      expect(popup?.textContent).toContain("/work");
    });
  });
});
