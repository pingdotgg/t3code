import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = { readonly environment: { readonly label: string }; hostPressure: HostPressure };
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === state.presentationsAtom
        ? new Map(
            [...state.configs.keys()].map((id) => [
              id,
              { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
            ]),
          )
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useHostPressures: () =>
    new Map([...state.configs].map(([id, machine]) => [id, machine.hostPressure])),
  useThreadShell: () => null,
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

function renderWarning(key?: string) {
  return (
    <SidebarProvider>
      <SidebarMenu>
        <SidebarHostPressureWarning key={key} />
      </SidebarMenu>
    </SidebarProvider>
  );
}

describe("SidebarHostPressureWarning", () => {
  it("renders a footer icon button with full label and opens details in a popover", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(renderWarning());
    const trigger = screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]");
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(trigger?.getAttribute("aria-label")).toBe("Memory is slowing agents on cups");

    await act(() => trigger!.click());
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Memory is slowing agents on cups");
    });
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(renderWarning());
    expect(
      screen.container
        .querySelector<HTMLButtonElement>("[data-host-pressure]")
        ?.getAttribute("aria-label"),
    ).toBe("cups is overloaded");
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    expect(document.body.textContent).toContain("cups is overloaded");
    await act(() => untilClear.click());
    expect(screen.container.querySelector("[data-host-pressure]")).toBeNull();

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(renderWarning("returned"));
    expect(
      screen.container
        .querySelector<HTMLButtonElement>("[data-host-pressure]")
        ?.getAttribute("aria-label"),
    ).toBe("cups is overloaded");
  });
});
