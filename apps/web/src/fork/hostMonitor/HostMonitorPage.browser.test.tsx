import "~/index.css";

import {
  EnvironmentId,
  type HostMonitorProcess,
  type HostMonitorSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { HostMonitorView } from "./hostMonitorState";

interface FakeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: string };
}

const mockState = vi.hoisted(() => ({
  view: null as HostMonitorView | null,
  viewTargets: [] as Array<string | null>,
  primary: null as FakeEnvironment | null,
  environments: [] as Array<FakeEnvironment>,
  denied: false,
  deniedScopes: [] as Array<string>,
}));

vi.mock("../../components/chat/GlobalVoiceInputIndicator", () => ({
  GlobalVoiceInputIndicator: () => null,
}));

vi.mock(import("./hostMonitorState"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useHostMonitorSnapshot: (environmentId: EnvironmentId | null) => {
      mockState.viewTargets.push(environmentId);
      return mockState.view!;
    },
  };
});

vi.mock(import("../../state/environments"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    usePrimaryEnvironment: () =>
      mockState.primary as ReturnType<typeof actual.usePrimaryEnvironment>,
    useEnvironments: () =>
      ({ environments: mockState.environments }) as unknown as ReturnType<
        typeof actual.useEnvironments
      >,
  };
});

vi.mock(import("../../state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentScopeDenied: (_environmentId, scope) => {
      mockState.deniedScopes.push(scope);
      return mockState.denied;
    },
  };
});

import { HostMonitorPage } from "./HostMonitorPage";

const GiB = 1024 ** 3;
const NOW = 1_700_000_120_000;

/** Pins `Date` to `NOW` for one test; timers stay real, so `expect.element` still polls. */
function pinnedNow(): Disposable {
  vi.setSystemTime(NOW);
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

function triplet(live: number, ewma30s = live, ewma5m = live) {
  return { live, ewma30s, ewma5m };
}

function proc(
  pid: number,
  ppid: number,
  name: string,
  cpu: number,
  rssGiB: number,
  overrides: Partial<HostMonitorProcess> = {},
): HostMonitorProcess {
  return {
    pid,
    ppid,
    startTimeTicks: String(pid * 100),
    uid: 1000,
    user: "dev",
    name,
    command: `/usr/bin/${name} --serve`,
    uptimeSeconds: 3_725,
    isT3Process: false,
    cpuPercent: triplet(cpu, cpu / 2, cpu / 4),
    rssBytes: triplet(rssGiB * GiB),
    ...overrides,
  };
}

function hostMonitorFixture(sampledAt = NOW): HostMonitorSnapshot {
  const history = Array.from({ length: 40 }, (_, index) => ({
    sampledAt: sampledAt - (39 - index) * 3_000,
    cpu: triplet(0.3 + 0.25 * Math.sin(index / 4), 0.35, 0.3),
    memoryUsedFraction: triplet(0.6 + 0.05 * Math.cos(index / 5), 0.62, 0.6),
    diskReadBytesPerSec: triplet(2_000_000 + 1_500_000 * Math.sin(index / 3), 2_000_000, 1_800_000),
    diskWriteBytesPerSec: triplet(800_000, 700_000, 600_000),
  }));
  return {
    version: 7,
    sampledAt,
    sampleIntervalMs: 3_000,
    hostname: "build-box",
    platform: "linux",
    cpuCount: 8,
    cpuTotal: triplet(0.42, 0.38, 0.3),
    cpuCores: Array.from({ length: 8 }, (_, id) => ({
      id,
      utilization: triplet([0.2, 0.95, 0.5, 0.1, 0.8, 0.3, 0.6, 0.05][id]!),
    })),
    memoryTotalBytes: 32 * GiB,
    memoryUsedBytes: triplet(20 * GiB, 19 * GiB, 18 * GiB),
    memoryAvailableBytes: 12 * GiB,
    memoryActiveBytes: 14 * GiB,
    memoryCacheBytes: 8 * GiB,
    mounts: [
      {
        mountPoint: "/",
        device: "/dev/sda1",
        totalBytes: 500 * GiB,
        freeBytes: 120 * GiB,
        usedBytes: 380 * GiB,
      },
      {
        mountPoint: "/data",
        device: "/dev/sdb1",
        totalBytes: 2000 * GiB,
        freeBytes: 150 * GiB,
        usedBytes: 1850 * GiB,
      },
    ],
    diskReadBytesPerSec: triplet(3_200_000, 2_000_000, 1_000_000),
    diskWriteBytesPerSec: triplet(900_000, 700_000, 500_000),
    history,
    processes: [
      proc(1, 0, "systemd", 0.2, 0.01, { uid: 0, user: "root", command: "/sbin/init splash" }),
      proc(100, 1, "t3-server", 12, 0.6, { isT3Process: true }),
      proc(101, 100, "claude", 35, 1.2, { isT3Process: true }),
      proc(102, 101, "node", 18, 0.4, { isT3Process: true }),
      proc(103, 100, "codex", 9, 0.8, { isT3Process: true }),
      proc(200, 1, "postgres", 4, 2.5, { user: "postgres", uid: 70 }),
      proc(201, 200, "postgres: writer", 1, 0.3, { user: "postgres", uid: 70 }),
      proc(400, 1, "python3", 0, 0.9, {
        command: "python3 train.py --config configs/large.yaml --epochs 40",
        cpuPercent: { live: null, ewma30s: null, ewma5m: null },
      }),
      proc(300, 1, "chrome-headless-shell-with-a-very-long-process-name", 22, 3.1),
    ],
  };
}

function ready(snapshot = hostMonitorFixture(), receivedAt = NOW): HostMonitorView {
  return { status: "ready", snapshot, receivedAt, stale: false };
}

const BUILD_BOX: FakeEnvironment = {
  environmentId: EnvironmentId.make("env-host-monitor"),
  label: "Build box",
  connection: { phase: "connected" },
};

const REMOTE_BOX: FakeEnvironment = {
  environmentId: EnvironmentId.make("env-remote"),
  label: "Remote box",
  connection: { phase: "connected" },
};

function reset(view: HostMonitorView) {
  mockState.view = view;
  mockState.viewTargets = [];
  mockState.primary = BUILD_BOX;
  mockState.environments = [BUILD_BOX];
  mockState.denied = false;
  mockState.deniedScopes = [];
}

const dialog = () => page.getByRole("dialog", { name: "System" });

async function useViewport(width: number, height: number) {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

describe("HostMonitorPage", () => {
  it("shows the collecting state while the server warms up", async () => {
    reset({ status: "warmingUp", stale: false });
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText("Collecting system metrics...")).toBeVisible();
  });

  it("shows the unavailable text when the first request fails", async () => {
    reset({ status: "loading", stale: true });
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect
      .element(dialog().getByText("System monitor is unavailable on this host."))
      .toBeVisible();
    await expect
      .element(dialog().getByText("Collecting system metrics..."))
      .not.toBeInTheDocument();
    expect(mockState.viewTargets.at(-1)).toBe("env-host-monitor");
  });

  it("shows the unavailable state", async () => {
    reset({
      status: "unavailable",
      reason: "System monitor is only supported on Linux hosts.",
      stale: false,
    });
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect
      .element(dialog().getByText("System monitor is only supported on Linux hosts."))
      .toBeVisible();
  });

  it("reads the only connected environment when there is no primary one", async () => {
    reset(ready());
    mockState.primary = null;
    mockState.environments = [REMOTE_BOX];
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByRole("region", { name: "CPU" })).toBeVisible();
    expect(mockState.viewTargets.at(-1)).toBe("env-remote");
  });

  it("prefers a connected environment and switches from the header picker", async () => {
    reset(ready());
    mockState.primary = null;
    mockState.environments = [{ ...BUILD_BOX, connection: { phase: "offline" } }, REMOTE_BOX];
    await using _viewport = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const picker = dialog().getByRole("combobox", { name: "Environment" });
    await expect.element(picker).toHaveTextContent("Remote box");
    expect(mockState.viewTargets.at(-1)).toBe("env-remote");
    await picker.click();
    await page.getByRole("option", { name: "Build box" }).click();
    await expect.element(picker).toHaveTextContent("Build box");
    expect(mockState.viewTargets.at(-1)).toBe("env-host-monitor");
  });

  it("shows the host and its picker on a phone", async () => {
    reset(ready());
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText("Build box", { exact: true })).toBeVisible();
    const header = (dialog().element() as HTMLElement).querySelector("header")!;
    expect(header.scrollWidth).toBeLessThanOrEqual(header.clientWidth);
  });

  it("shows the environment picker on a phone", async () => {
    reset(ready());
    mockState.environments = [BUILD_BOX, REMOTE_BOX];
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const picker = dialog().getByRole("combobox", { name: "Environment" });
    await expect.element(picker).toBeVisible();
    await expect.element(picker).toHaveTextContent("Build box");
  });

  it("shows the cards, follows the average mode, and rolls up a collapsed subtree", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const cpuCard = dialog().getByRole("region", { name: "CPU" });
    await expect.element(cpuCard.getByText("8 cores")).toBeVisible();
    await expect.element(cpuCard.getByText("42%")).toBeVisible();
    await expect.element(dialog().getByText("Active 14.0 GB · Cache 8.00 GB")).toBeVisible();
    await expect.element(dialog().getByText("120 GB free")).toBeVisible();

    await dialog().getByRole("button", { name: "5m" }).click();
    await expect.element(cpuCard.getByText("30%")).toBeVisible();

    await dialog().getByRole("button", { name: "t3-server", exact: true }).click();
    await expect.element(dialog().getByText("+3")).toBeVisible();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();

    await dialog().getByRole("button", { name: "Expand all" }).click();
    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();
  });

  it("shows each command line inline and keeps init open on collapse all", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    // Arguments show in the row itself, before any detail tray opens.
    await expect
      .element(dialog().getByText("train.py --config configs/large.yaml --epochs 40"))
      .toBeVisible();
    await expect.element(dialog().getByRole("term")).not.toBeInTheDocument();
    // pid 1 runs `/sbin/init splash`, so its row reads `init splash`.
    await expect.element(dialog().getByText("splash", { exact: true })).toBeVisible();

    await dialog().getByRole("button", { name: "Collapse all" }).click();
    await expect
      .element(dialog().getByRole("button", { name: "init", exact: true }))
      .toHaveAttribute("aria-expanded", "true");
    await expect
      .element(dialog().getByRole("button", { name: "t3-server", exact: true }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(dialog().getByText("+3", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("+1", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
    await expect.element(dialog().getByText("writer --serve")).not.toBeInTheDocument();
  });

  it("fits every process row on a phone without horizontal scroll", async () => {
    reset(ready());
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText("train.py", { exact: false })).toBeVisible();
    const root = dialog().element() as HTMLElement;
    const table = root.querySelector('[role="table"]') as HTMLElement;
    expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
    for (const row of table.querySelectorAll<HTMLElement>('[role="row"]')) {
      expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(
        table.getBoundingClientRect().right + 0.5,
      );
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("toggles a subtree from its chevron by keyboard without opening the tray", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const chevron = dialog().getByRole("button", { name: "t3-server", exact: true });
    const tray = dialog().getByText("/usr/bin/t3-server --serve");
    (chevron.element() as HTMLElement).focus();

    await userEvent.keyboard("{Enter}");
    await expect.element(chevron).toHaveAttribute("aria-expanded", "false");
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
    await expect.element(tray).not.toBeInTheDocument();

    await userEvent.keyboard(" ");
    await expect.element(chevron).toHaveAttribute("aria-expanded", "true");
    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();
    await expect.element(tray).not.toBeInTheDocument();
  });

  it("filters processes and shows the empty result", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const search = dialog().getByRole("searchbox", { name: "Filter processes..." });
    await search.fill("writer");
    await expect.element(dialog().getByText("writer --serve")).toBeVisible();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
    // Collapse edits wait for the filter to clear, so they cannot change hidden state.
    await expect.element(dialog().getByRole("button", { name: "Collapse all" })).toBeDisabled();
    await expect.element(dialog().getByRole("button", { name: "Expand all" })).toBeDisabled();
    await expect
      .element(dialog().getByRole("button", { name: "postgres", exact: true }))
      .toBeDisabled();
    await search.fill("no-such-process");
    await expect.element(dialog().getByText("No matching processes.")).toBeVisible();
    await dialog().getByRole("button", { name: "List" }).click();
    await expect.element(dialog().getByText("No matching processes.")).toBeVisible();
  });

  it("opens a read-only detail tray with the full command line", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await dialog().getByText("python3", { exact: true }).click();
    await expect
      .element(dialog().getByText("python3 train.py --config configs/large.yaml --epochs 40"))
      .toBeVisible();
    for (const label of ["PID", "PPID", "User", "Uptime", "Command"]) {
      await expect
        .element(dialog().getByRole("term").getByText(label, { exact: true }))
        .toBeVisible();
    }
    await expect.element(dialog().getByText("1h 2m")).toBeVisible();
    expect(
      dialog()
        .getByRole("button", { name: /^(Stop|Kill)$/ })
        .elements(),
    ).toEqual([]);
  });

  it("needs environment maintain access", async () => {
    reset(ready());
    mockState.denied = true;
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect
      .element(dialog().getByText("System monitor is unavailable on this host."))
      .toBeVisible();
    expect(mockState.deniedScopes.at(-1)).toBe("environment:maintain");
    expect(mockState.viewTargets.at(-1)).toBeNull();
  });

  it("stops polling while paused and shows the sample age", async () => {
    using _now = pinnedNow();
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText(/^Last updated/)).not.toBeInTheDocument();
    await dialog().getByRole("button", { name: "Pause" }).click();
    await expect.element(dialog().getByRole("button", { name: "Resume" })).toBeVisible();
    await expect.element(dialog().getByText(/^Last updated .+ ago$/)).toBeVisible();
    expect(mockState.viewTargets.at(-1)).toBeNull();
    await expect.element(dialog().getByRole("region", { name: "CPU" })).toBeVisible();

    await dialog().getByRole("button", { name: "Resume" }).click();
    await expect.element(dialog().getByRole("button", { name: "Pause" })).toBeVisible();
    expect(mockState.viewTargets.at(-1)).toBe("env-host-monitor");
  });

  it("clears the paused snapshot once resumed and later switches cleanly to warmingUp", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await dialog().getByRole("button", { name: "Pause" }).click();
    await dialog().getByRole("button", { name: "Resume" }).click();
    await expect.element(dialog().getByRole("region", { name: "CPU" })).toBeVisible();

    mockState.view = { status: "warmingUp", stale: false };
    await dialog().getByRole("button", { name: "30s" }).click();
    await expect.element(dialog().getByText("Collecting system metrics...")).toBeVisible();
    await expect.element(dialog().getByRole("region", { name: "CPU" })).not.toBeInTheDocument();
  });

  it("marks a snapshot whose latest poll failed with its sample age", async () => {
    using _now = pinnedNow();
    reset({ ...ready(), stale: true } as HostMonitorView);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText(/^Last updated .+ ago$/)).toBeVisible();
  });

  it("marks a snapshot received over five sample intervals ago while polls succeed", async () => {
    using _now = pinnedNow();
    reset(ready(hostMonitorFixture(), NOW - 20_000));
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText("Last updated 20s ago")).toBeVisible();
  });

  it("ignores the host clock when the snapshot just arrived", async () => {
    using _now = pinnedNow();
    // The host clock runs an hour behind this browser.
    reset(ready(hostMonitorFixture(NOW - 3_600_000)));
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByRole("region", { name: "CPU" })).toBeVisible();
    await expect.element(dialog().getByText(/^Last updated .+ ago$/)).not.toBeInTheDocument();
  });

  it("keeps a deep process tree inside the process column on a phone", async () => {
    const deep = Array.from({ length: 12 }, (_, index) =>
      proc(500 + index, index === 0 ? 1 : 499 + index, `deep-${index + 1}`, 1, 0.1),
    );
    const fixture = hostMonitorFixture();
    reset(ready({ ...fixture, processes: [...fixture.processes, ...deep] }));
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await dialog().getByRole("button", { name: "Expand all" }).click();
    const deepest = dialog().getByText("deep-12", { exact: true });
    await expect.element(deepest).toBeInTheDocument();
    const nameCell = (deepest.element() as HTMLElement).closest('[role="cell"]')!;
    const cpuCell = nameCell.nextElementSibling!.nextElementSibling!;
    const chevron = nameCell.querySelector("button, span.size-4")!;
    expect(chevron.getBoundingClientRect().right).toBeLessThanOrEqual(
      cpuCell.getBoundingClientRect().left,
    );
    expect(nameCell.scrollWidth).toBeLessThanOrEqual(nameCell.clientWidth);
  });
});
