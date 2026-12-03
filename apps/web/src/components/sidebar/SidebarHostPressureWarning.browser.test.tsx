import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostPressure,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = { readonly environment: { readonly label: string }; hostPressure: HostPressure };
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  threads: [] as Array<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "title" | "latestRun" | "issues"> & {
      runtime: Pick<NonNullable<EnvironmentThreadShell["runtime"]>, "status" | "activityStartedAt">;
    }
  >,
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
  useThreadShell: () => null,
  useThreadShells: () => state.threads,
}));
vi.mock("../../hooks/useNowSecond", () => ({
  useNowSecond: () => Date.parse("2026-12-03T15:40:00Z"),
}));
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.threads = [];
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

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(screen.container.textContent).toBe("cups mem:n/a cpu:n/a");
  });

  it("reveals a truncated warning on hover and opens its details on click", async () => {
    const label = "Build MacBook Pro for the integration team";
    const warning = `${label} mem:n/a cpu:n/a`;
    setup({ [label]: { cpu: "severe" } });
    await using screen = await render(
      <SharedTooltipProvider>
        <div className="w-44">
          <SidebarHostPressureWarning />
        </div>
      </SharedTooltipProvider>,
    );
    const title = screen.getByText(warning, { exact: true }).element();
    expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);

    const trigger = screen.getByRole("button", { name: warning });
    await userEvent.hover(trigger);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
        warning,
      ),
    );

    await userEvent.click(trigger);
    await expect.element(page.getByRole("dialog")).toBeVisible();
  });

  it("collapses strained machines into one notice listing each", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" }, vps: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    const pills = screen.container.querySelectorAll<HTMLButtonElement>("[data-host-pressure]");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toBe("cups mem:n/a cpu:n/a · nucbox mem:n/a cpu:n/a");

    await act(() => pills[0]!.click());
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="popover-popup"]');
      expect(popup?.textContent).toContain("cups");
      expect(popup?.textContent).toContain("nucbox");
      expect(popup?.textContent).not.toContain("vps");
    });
  });

  it("shows measured pressure and every running issue on the affected host", async () => {
    setup({
      cups: {
        memory: "severe",
        cpu: "severe",
        io: "severe",
        severeSince: {
          cpu: Date.parse("2026-12-03T15:10:00Z"),
          io: Date.parse("2026-12-03T15:35:00Z"),
        },
        measurements: {
          memoryUsedBytes: 12 * 1024 ** 3,
          memoryTotalBytes: 16 * 1024 ** 3,
          memoryStalledPercent: 2,
          agentMemoryStalledPercent: 30,
          cpuLoadOne: 13.5,
          cpuCount: 8,
          cpuBusyPercent: 98,
          cpuWaitingPercent: 75,
          ioStalledPercent: 60,
          diskTotalBytes: null,
        },
      },
      nucbox: {},
    });
    const running = {
      environmentId: EnvironmentId.make("cups"),
      id: ThreadId.make("cups-other-thread"),
      title: "Verify rollout",
      runtime: { status: "running" as const, activityStartedAt: "2026-12-03T15:03:00Z" },
      latestRun: null,
      issues: [
        {
          tracker: IssueTrackerKind.make("github"),
          host: "github.com",
          scope: "flexi767/t3code",
          key: "42",
          projectId: ProjectId.make("t3code"),
          url: "https://github.com/flexi767/t3code/issues/42",
          source: "agent" as const,
          linkedAt: "2026-12-03T15:03:00Z",
          displayKey: "#42",
          title: "Rollout verification",
        },
      ],
    };
    state.threads = [
      running,
      { ...running, id: ThreadId.make("cups-thread"), title: "Build release", issues: [] },
      {
        ...running,
        id: ThreadId.make("remote-thread"),
        environmentId: EnvironmentId.make("nucbox"),
        title: "Other host",
      },
      {
        ...running,
        id: ThreadId.make("waiting-thread"),
        title: "Waiting for input",
        runtime: { ...running.runtime, status: "waiting" },
      },
    ];
    await using screen = await render(<SidebarHostPressureWarning />);
    const trigger = screen.getByRole("button", { name: "cups mem:12.0 GB cpu:13.5" });
    await userEvent.click(trigger);
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Memory pressure")).toBeVisible();
    await expect.element(dialog.getByText(/Agents fully stalled on memory 30%/)).toBeVisible();
    await expect.element(dialog.getByText("CPU contention")).toBeVisible();
    await expect.element(dialog.getByText("Storage I/O stalls")).toBeVisible();
    await expect.element(dialog.getByText(/75%.*waiting for CPU/)).toBeVisible();
    await expect.element(dialog.getByText(/60%.*waiting on I\/O/)).toBeVisible();
    await expect.element(dialog.getByText(/Severe since.*30m/)).toBeVisible();
    await expect.element(dialog.getByText(/Severe since.*5m/)).toBeVisible();
    await expect.element(dialog.getByText("2 agents running")).toBeVisible();
    await expect.element(dialog.getByText("Verify rollout")).toBeVisible();
    await expect.element(dialog.getByText("Build release")).toBeVisible();
    await expect
      .element(dialog.getByText(/flexi767\/t3code#42.*Rollout verification/))
      .toBeVisible();
    expect(dialog.getByText(/Started.*37m/).elements()).toHaveLength(2);
    expect(dialog.getByText("Other host").elements()).toHaveLength(0);
    expect(dialog.getByText("Waiting for input").elements()).toHaveLength(0);
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarHostPressureWarning />);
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
    await act(() => untilClear.click());
    expect(screen.container.textContent).toBe("");

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarHostPressureWarning key="returned" />);
    expect(screen.container.textContent).toBe("cups mem:n/a cpu:n/a");
  });

  it("leaves out a disconnected machine's last reading", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" } }, ["nucbox"]);
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.textContent).toBe("cups mem:n/a cpu:n/a");
  });
});
