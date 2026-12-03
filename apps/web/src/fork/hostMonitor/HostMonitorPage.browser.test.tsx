import "~/index.css";

import {
  EnvironmentId,
  type HostMonitorProcess,
  type HostMonitorSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { dismissContextMenu } from "../../contextMenuFallback";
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
  const liveCores = [0.2, 0.95, 0.5, 0.1, 0.8, 0.3, 0.6, 0.05];
  const fiveMinCores = [0.15, 0.64, 0.4, 0.08, 0.55, 0.25, 0.45, 0.04];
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
      utilization: triplet(liveCores[id]!, liveCores[id]!, fiveMinCores[id]!),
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
      proc(1, 0, "systemd", 0.2, 0.01, {
        uid: 0,
        user: "root",
        command: "/sbin/init splash",
        uptimeSeconds: 86_400,
      }),
      proc(100, 1, "t3-server", 12, 0.6, { isT3Process: true, uptimeSeconds: 7_200 }),
      proc(101, 100, "claude", 35, 1.2, { isT3Process: true, uptimeSeconds: 3_725 }),
      proc(102, 101, "node", 18, 0.4, { isT3Process: true, uptimeSeconds: 1_800 }),
      proc(103, 100, "codex", 9, 0.8, { isT3Process: true, uptimeSeconds: 900 }),
      proc(200, 1, "postgres", 4, 2.5, { user: "postgres", uid: 70, uptimeSeconds: null }),
      proc(201, 200, "postgres: writer", 1, 0.3, {
        user: "postgres",
        uid: 70,
        uptimeSeconds: 45,
      }),
      proc(400, 1, "python3", 0, 0.9, {
        command: "python3 train.py --config configs/large.yaml --epochs 40",
        cpuPercent: { live: null, ewma30s: null, ewma5m: null },
        uptimeSeconds: 120,
      }),
      proc(300, 1, "chrome-headless-shell-with-a-very-long-process-name", 22, 3.1, {
        uptimeSeconds: 500,
      }),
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

function bodyRows(): HTMLElement[] {
  const table = (dialog().element() as HTMLElement).querySelector('[role="table"]')!;
  return [...table.querySelectorAll<HTMLElement>('[role="row"]')].slice(1);
}

function rowByProgram(program: string): HTMLElement {
  const match = bodyRows().find((row) => {
    const firstCell = row.querySelector('[role="cell"]');
    return firstCell?.textContent?.includes(program) ?? false;
  });
  if (!match) throw new Error(`Row for "${program}" not found`);
  return match;
}

function openRowContextMenu(program: string) {
  rowByProgram(program).dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 2,
      clientX: 120,
      clientY: 160,
    }),
  );
}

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

  it("shows Split Cockpit ring gauges, per-core bars on desktop, and follows Live/30s/5m", async () => {
    reset(ready());
    await using _viewport = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const vitals = dialog().getByRole("complementary", { name: "System vitals" });
    const cpuCard = dialog().getByRole("region", { name: "CPU" });
    const memoryCard = dialog().getByRole("region", { name: "Memory" });
    const diskCard = dialog().getByRole("region", { name: "Disk" });

    await expect.element(cpuCard.getByText("8 cores")).toBeVisible();
    await expect.element(cpuCard.getByText("42%")).toBeVisible();
    await expect.element(cpuCard.getByText("95%")).toBeVisible();
    await expect.element(memoryCard.getByText("63%")).toBeVisible();
    await expect.element(memoryCard.getByText("Cache 8.00 GB")).toBeVisible();
    await expect.element(diskCard.getByText("76%")).toBeVisible();
    await expect.element(diskCard.getByText("120 GB free")).toBeVisible();

    const vitalsRect = (vitals.element() as HTMLElement).getBoundingClientRect();
    const table = (dialog().element() as HTMLElement).querySelector('[role="table"]')!;
    const tableRect = table.getBoundingClientRect();
    expect(vitalsRect.right).toBeLessThanOrEqual(tableRect.left + 1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    for (const card of [cpuCard, memoryCard, diskCard]) {
      const element = card.element() as HTMLElement;
      expect(element.querySelectorAll("svg").length).toBe(1);
      expect(element.querySelectorAll("svg circle").length).toBe(2);
      expect(element.querySelectorAll("svg path, svg polyline").length).toBe(0);
    }

    await dialog().getByRole("button", { name: "5m" }).click();
    await expect.element(cpuCard.getByText("30%")).toBeVisible();
    await expect.element(cpuCard.getByText("64%")).toBeVisible();
  });

  it("collapses the vitals rail into a compact 3-column ring strip above processes on a phone", async () => {
    reset(ready());
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const vitals = dialog().getByRole("complementary", { name: "System vitals" });
    const cpuCard = dialog().getByRole("region", { name: "CPU" });
    const memoryCard = dialog().getByRole("region", { name: "Memory" });
    const diskCard = dialog().getByRole("region", { name: "Disk" });

    await expect.element(cpuCard.getByText("42%")).toBeVisible();
    await expect.element(memoryCard.getByText("63%")).toBeVisible();
    await expect.element(diskCard.getByText("76%")).toBeVisible();

    await expect.element(cpuCard.getByText("95%")).not.toBeVisible();
    await expect.element(diskCard.getByText("120 GB free")).not.toBeVisible();

    const cpuRect = (cpuCard.element() as HTMLElement).getBoundingClientRect();
    const memRect = (memoryCard.element() as HTMLElement).getBoundingClientRect();
    const diskRect = (diskCard.element() as HTMLElement).getBoundingClientRect();
    expect(Math.abs(cpuRect.top - memRect.top)).toBeLessThanOrEqual(2);
    expect(Math.abs(memRect.top - diskRect.top)).toBeLessThanOrEqual(2);

    const vitalsEl = vitals.element() as HTMLElement;
    const table = (dialog().element() as HTMLElement).querySelector('[role="table"]')!;
    expect(vitalsEl.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      table.getBoundingClientRect().top + 1,
    );
    expect(vitalsEl.scrollWidth).toBeLessThanOrEqual(vitalsEl.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("defaults to a clean list view with inline uptime and descending-only CPU/Memory sorting", async () => {
    reset(ready());
    await using _viewport = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });

    // No global Tree/List toggle or Collapse/Expand buttons.
    await expect.element(dialog().getByRole("button", { name: "Tree" })).not.toBeInTheDocument();
    await expect.element(dialog().getByRole("button", { name: "List" })).not.toBeInTheDocument();
    await expect
      .element(dialog().getByRole("button", { name: "Collapse all" }))
      .not.toBeInTheDocument();
    await expect
      .element(dialog().getByRole("button", { name: "Expand all" }))
      .not.toBeInTheDocument();

    // Inline command arguments and inline uptime are shown directly in list rows.
    await expect
      .element(dialog().getByText("train.py --config configs/large.yaml --epochs 40"))
      .toBeVisible();
    await expect.element(dialog().getByText("1h 2m", { exact: true })).toBeVisible();

    const cpuHeader = dialog().getByRole("columnheader", { name: "CPU" });
    const memoryHeader = dialog().getByRole("columnheader", { name: "Memory" });
    const pidHeader = dialog().getByRole("columnheader", { name: "PID" });
    const uptimeHeader = dialog().getByRole("columnheader", { name: "Uptime" });
    const processHeader = dialog().getByRole("columnheader", { name: "Process" });

    // Default CPU descending: claude (35%) first, unmeasured python3 last.
    await expect.element(cpuHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("claude");
    expect(bodyRows().at(-1)!.textContent).toContain("python3");

    // Clicking CPU again stays descending (never flips to ascending).
    await cpuHeader.click();
    await expect.element(cpuHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("claude");

    // Clicking Memory sorts descending and stays descending on repeat click.
    await memoryHeader.click();
    await expect.element(memoryHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("chrome-headless-shell");
    await memoryHeader.click();
    await expect.element(memoryHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("chrome-headless-shell");

    // PID, Uptime, and Process toggle between ascending and descending.
    await pidHeader.click();
    await expect.element(pidHeader).toHaveAttribute("aria-sort", "ascending");
    expect(bodyRows()[0]!.textContent).toContain("init");
    await pidHeader.click();
    await expect.element(pidHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("python3");

    await uptimeHeader.click();
    await expect.element(uptimeHeader).toHaveAttribute("aria-sort", "descending");
    expect(bodyRows()[0]!.textContent).toContain("init");
    await uptimeHeader.click();
    await expect.element(uptimeHeader).toHaveAttribute("aria-sort", "ascending");
    expect(bodyRows()[0]!.textContent).toContain("postgres");

    await processHeader.click();
    await expect.element(processHeader).toHaveAttribute("aria-sort", "ascending");
    await processHeader.click();
    await expect.element(processHeader).toHaveAttribute("aria-sort", "descending");

    // Clicking or hovering a list row never opens a detail tray or hover tooltip.
    await dialog().getByText("python3", { exact: true }).click();
    await expect.element(dialog().getByRole("term")).not.toBeInTheDocument();
    await userEvent.hover(dialog().getByText("python3", { exact: true }));
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  });

  it("filters processes in list view and shows the process count and empty result", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    await expect.element(dialog().getByText("9 processes", { exact: true })).toBeVisible();
    const search = dialog().getByRole("searchbox", { name: "Filter processes..." });
    await search.fill("writer");
    await expect.element(dialog().getByText("1 process", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("postgres: writer", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
    await search.fill("no-such-process");
    await expect.element(dialog().getByText("0 processes", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("No matching processes.")).toBeVisible();
  });

  it("copies PID and command from the row right-click context menu", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    using clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("python3");
    const copyPid = page.getByRole("menuitem", { name: "Copy PID", exact: true });
    await expect
      .element(page.getByRole("menuitem", { name: "Show process tree", exact: true }))
      .toBeVisible();
    await expect.element(copyPid).toBeVisible();
    await userEvent.click(copyPid);
    await vi.waitFor(() => expect(clipboard).toHaveBeenCalledWith("400"));

    openRowContextMenu("python3");
    const copyCommand = page.getByRole("menuitem", { name: "Copy command", exact: true });
    await expect.element(copyCommand).toBeVisible();
    await userEvent.click(copyCommand);
    await vi.waitFor(() =>
      expect(clipboard).toHaveBeenCalledWith(
        "python3 train.py --config configs/large.yaml --epochs 40",
      ),
    );
  });

  it("opens the row context menu from the keyboard on list rows", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    const row = rowByProgram("claude");
    expect(row.getAttribute("tabindex")).toBe("0");
    row.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    const showTree = page.getByRole("menuitem", { name: "Show process tree", exact: true });
    await expect.element(showTree).toBeVisible();
    await userEvent.click(showTree);
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();
  });

  it("opens the row context menu on touch long-press and cancels when dragging", async () => {
    reset(ready());
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    const row = rowByProgram("claude");
    const bounds = row.getBoundingClientRect();
    const startX = Math.round(bounds.left + 20);
    const startY = Math.round(bounds.top + bounds.height / 2);

    {
      using _timers = fakeTimers();

      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: startX,
          clientY: startY,
        }),
      );
      row.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: startX,
          clientY: startY + 24,
        }),
      );
      await act(() => vi.advanceTimersByTime(600));
      expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
      row.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "touch",
        }),
      );

      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          isPrimary: true,
          pointerId: 2,
          pointerType: "touch",
          clientX: startX,
          clientY: startY,
        }),
      );
      await act(() => vi.advanceTimersByTime(500));
      const firstMenu = document.querySelector('[data-context-menu="true"]');
      expect(firstMenu).not.toBeNull();

      await act(() => vi.advanceTimersByTime(50));
      openRowContextMenu("claude");
      await act(() => vi.advanceTimersByTime(50));
      const replacementMenu = document.querySelector('[data-context-menu="true"]');
      expect(replacementMenu).not.toBeNull();
      expect(replacementMenu).not.toBe(firstMenu);
    }

    const showTree = page.getByRole("menuitem", { name: "Show process tree", exact: true });
    await expect.element(showTree).toBeVisible();
    await userEvent.click(showTree);
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();
  });

  it("updates the focused tree heading when the process execs a new program even if an ancestor is collapsed", async () => {
    const snapshot = hostMonitorFixture();
    reset(ready(snapshot));
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("claude");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();
    await expect.element(dialog().getByText("4 in lineage", { exact: true })).toBeVisible();

    await dialog().getByText("t3-server", { exact: true }).click();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
    await expect.element(dialog().getByText("4 in lineage", { exact: true })).toBeVisible();

    mockState.view = ready({
      ...snapshot,
      version: snapshot.version + 1,
      processes: snapshot.processes.map((item) =>
        item.pid === 101 ? { ...item, name: "worker", command: "/usr/bin/worker --run" } : item,
      ),
    });
    await dialog().getByRole("button", { name: "30s" }).click();
    await expect.element(dialog().getByText("Process tree · worker (PID 101)")).toBeVisible();
  });

  it("opens a focused single-process tree, folds by row click or keyboard, re-focuses, and restores list search on Back", async () => {
    reset(ready());
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };

    const search = dialog().getByRole("searchbox", { name: "Filter processes..." });
    await search.fill("claude");
    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();

    openRowContextMenu("claude");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));

    // Toolbar shows Back and focused process label.
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();
    // Shows only root-to-target chain (init -> t3-server -> claude) and descendant (node).
    expect(bodyRows().map((row) => row.querySelector('[role="cell"]')!.textContent)).toEqual([
      "initsplash",
      "t3-server--serve",
      "claude--serve",
      "node--serve",
    ]);
    await expect.element(dialog().getByText("codex", { exact: true })).not.toBeInTheDocument();
    await expect.element(dialog().getByText("postgres", { exact: true })).not.toBeInTheDocument();

    // Right-clicking the currently focused target omits `Show process tree`.
    openRowContextMenu("claude");
    await expect
      .element(page.getByRole("menuitem", { name: "Copy PID", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: "Show process tree", exact: true }))
      .not.toBeInTheDocument();
    dismissContextMenu(false);

    // Leaf row has no aria-expanded.
    expect(rowByProgram("node").hasAttribute("aria-expanded")).toBe(false);

    // Clicking anywhere on an ancestor row collapses its focused subtree (+2, excluding codex).
    await dialog().getByText("t3-server", { exact: true }).click();
    await expect.element(dialog().getByText("+2", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();

    // Keyboard Enter and Space toggle expand/collapse on the focused row.
    const t3Row = rowByProgram("t3-server");
    t3Row.focus();
    await userEvent.keyboard("{Enter}");
    expect(t3Row.getAttribute("aria-expanded")).toBe("true");
    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();

    await userEvent.keyboard(" ");
    expect(t3Row.getAttribute("aria-expanded")).toBe("false");
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();

    // Right-clicking an ancestor re-focuses the tree on that ancestor (now showing codex too).
    openRowContextMenu("t3-server");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    await expect.element(dialog().getByText("Process tree · t3-server (PID 100)")).toBeVisible();
    await expect.element(dialog().getByText("codex", { exact: true })).toBeVisible();

    // Clicking Back returns to List view with the previous search query intact.
    await dialog().getByRole("button", { name: "Back" }).click();
    await expect.element(search).toHaveValue("claude");
    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();
    await expect.element(dialog().getByText("codex", { exact: true })).not.toBeInTheDocument();
  });

  it("shows an exited message when the focused process stops running", async () => {
    const snapshot = hostMonitorFixture();
    reset(ready(snapshot));
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("claude");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();

    mockState.view = ready({
      ...snapshot,
      version: snapshot.version + 1,
      processes: snapshot.processes.filter((item) => item.pid !== 101),
    });
    await dialog().getByRole("button", { name: "30s" }).click();
    await expect.element(dialog().getByText("This process is no longer running.")).toBeVisible();
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();
    await expect.element(dialog().getByText(/in lineage/)).not.toBeInTheDocument();
  });

  it("keeps short program names untruncated beside long arguments and scrolls long lists inside the workbench", async () => {
    const extra = Array.from({ length: 30 }, (_, index) =>
      proc(700 + index, 1, `svc-${index}`, 0.5, 0.05),
    );
    const fixture = hostMonitorFixture();
    const longArgsNode = proc(102, 101, "node", 18, 0.4, {
      command:
        "/usr/bin/node /opt/t3code/apps/server/src/bin.ts start --mode web --port 6070 --very-long-argument-tail",
    });
    reset(
      ready({
        ...fixture,
        processes: [
          ...fixture.processes.filter((item) => item.pid !== 102),
          longArgsNode,
          ...extra,
        ],
      }),
    );

    await using _desktop = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const desktopNode = dialog().getByText("node", { exact: true });
    await expect.element(desktopNode).toBeVisible();
    const desktopNodeEl = desktopNode.element() as HTMLElement;
    expect(desktopNodeEl.scrollWidth).toBeLessThanOrEqual(desktopNodeEl.clientWidth);

    const table = (dialog().element() as HTMLElement).querySelector(
      '[role="table"]',
    ) as HTMLElement;
    expect(table.scrollHeight).toBeGreaterThan(table.clientHeight);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    await using _phone = await useViewport(361, 662);
    await expect.element(desktopNode).toBeVisible();
    expect(desktopNodeEl.scrollWidth).toBeLessThanOrEqual(desktopNodeEl.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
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

  it("keeps a deep focused process tree inside the process column on a phone", async () => {
    const deep = Array.from({ length: 12 }, (_, index) =>
      proc(500 + index, index === 0 ? 1 : 499 + index, `deep-${index + 1}`, 1, 0.1),
    );
    const fixture = hostMonitorFixture();
    reset(ready({ ...fixture, processes: [...fixture.processes, ...deep] }));
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("deep-12");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    const deepest = dialog().getByText("deep-12", { exact: true });
    await expect.element(deepest).toBeVisible();

    const row = (deepest.element() as HTMLElement).closest('[role="row"]')!;
    const cells = row.querySelectorAll<HTMLElement>('[role="cell"]');
    const nameCell = cells[0]!;
    const cpuCell = cells[3]!;
    expect(nameCell.getBoundingClientRect().right).toBeLessThanOrEqual(
      cpuCell.getBoundingClientRect().left,
    );
    expect(nameCell.scrollWidth).toBeLessThanOrEqual(nameCell.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("keeps the Process column unsqueezed at the 768px Split Cockpit breakpoint and expands to 5 columns when wider", async () => {
    reset(ready());
    await using _tablet = await useViewport(768, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const vitals = dialog().getByRole("complementary", { name: "System vitals" });
    const table = (dialog().element() as HTMLElement).querySelector('[role="table"]')!;
    expect((vitals.element() as HTMLElement).getBoundingClientRect().right).toBeLessThanOrEqual(
      table.getBoundingClientRect().left + 1,
    );
    await expect
      .element(dialog().getByRole("columnheader", { name: "PID", includeHidden: true }))
      .not.toBeVisible();
    await expect
      .element(dialog().getByRole("columnheader", { name: "Uptime", includeHidden: true }))
      .not.toBeVisible();
    const claudeCell = rowByProgram("claude").querySelector('[role="cell"]') as HTMLElement;
    expect(claudeCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(160);

    await using _desktop = await useViewport(1024, 800);
    await expect.element(dialog().getByRole("columnheader", { name: "PID" })).toBeVisible();
    await expect.element(dialog().getByRole("columnheader", { name: "Uptime" })).toBeVisible();
    expect(claudeCell.getBoundingClientRect().width).toBeGreaterThanOrEqual(200);
  });

  it("keeps medium program names and argless program names untruncated when the Process cell has room", async () => {
    const fixture = hostMonitorFixture();
    reset(
      ready({
        ...fixture,
        processes: [
          ...fixture.processes,
          proc(601, 1, "systemd-journald", 5, 0.2, {
            command: "/usr/lib/systemd/systemd-journald --flush",
          }),
          proc(602, 1, "chrome-headless-shell-worker-bin", 4, 0.2, {
            command: "/usr/bin/chrome-headless-shell-worker-bin",
          }),
        ],
      }),
    );
    await using _desktop = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const argless = dialog().getByText("chrome-headless-shell-worker-bin", { exact: true });
    await expect.element(argless).toBeVisible();
    const arglessEl = argless.element() as HTMLElement;
    expect(arglessEl.scrollWidth).toBeLessThanOrEqual(arglessEl.clientWidth);

    await using _phone = await useViewport(361, 662);
    const medium = dialog().getByText("systemd-journald", { exact: true });
    await expect.element(medium).toBeVisible();
    const mediumEl = medium.element() as HTMLElement;
    expect(mediumEl.scrollWidth).toBeLessThanOrEqual(mediumEl.clientWidth);
  });

  it("keeps process rows reachable on short stacked viewports and phone virtual keyboards", async () => {
    const extra = Array.from({ length: 20 }, (_, index) =>
      proc(700 + index, 1, `svc-${index}`, 0.5, 0.05),
    );
    const fixture = hostMonitorFixture();
    reset(ready({ ...fixture, processes: [...fixture.processes, ...extra] }));
    await using _keyboard = await useViewport(361, 280);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const dialogEl = dialog().element() as HTMLElement;
    const headerRect = dialogEl.querySelector("header")!.getBoundingClientRect();
    const targetRow = rowByProgram("svc-10");
    targetRow.scrollIntoView({ block: "center" });
    const rowRect = targetRow.getBoundingClientRect();
    expect(rowRect.height).toBeGreaterThan(0);
    expect(rowRect.top).toBeGreaterThanOrEqual(headerRect.bottom - 1);
    expect(rowRect.bottom).toBeLessThanOrEqual(dialogEl.getBoundingClientRect().bottom + 1);
  });

  it("keeps the program name visible on a deep collapsed row on a 361px phone", async () => {
    const deep = Array.from({ length: 12 }, (_, index) =>
      proc(500 + index, index === 0 ? 1 : 499 + index, `deep-${index + 1}`, 1, 0.1),
    );
    const extraChildren = Array.from({ length: 10 }, (_, index) =>
      proc(550 + index, 507, `leaf-${index + 1}`, 0.5, 0.05),
    );
    const fixture = hostMonitorFixture();
    reset(ready({ ...fixture, processes: [...fixture.processes, ...deep, ...extraChildren] }));
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("deep-8");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    await dialog().getByText("deep-8", { exact: true }).click();
    await expect.element(dialog().getByText("+14", { exact: true })).toBeVisible();

    const programEl = dialog().getByText("deep-8", { exact: true }).element() as HTMLElement;
    expect(programEl.getBoundingClientRect().width).toBeGreaterThanOrEqual(40);
    expect(programEl.scrollWidth).toBeLessThanOrEqual(programEl.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("does not truncate 5-digit multicore CPU percentages", async () => {
    const fixture = hostMonitorFixture();
    reset(
      ready({
        ...fixture,
        processes: [
          ...fixture.processes,
          proc(650, 1, "big-compile", 10_000, 4.2, { uptimeSeconds: 90 }),
        ],
      }),
    );
    await using _desktop = await useViewport(1280, 800);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    const cpuCell = rowByProgram("big-compile").querySelectorAll<HTMLElement>('[role="cell"]')[3]!;
    expect(cpuCell.textContent).toBe("10000.0%");
    expect(cpuCell.scrollWidth).toBeLessThanOrEqual(cpuCell.clientWidth);

    await using _phone = await useViewport(361, 662);
    expect(cpuCell.scrollWidth).toBeLessThanOrEqual(cpuCell.clientWidth);
  });

  it("keeps suppressing the synthetic click when a native contextmenu replaces an open long-press menu", async () => {
    reset(ready());
    await using _viewport = await useViewport(361, 662);
    await using _screen = await render(<HostMonitorPage />, { router: "/system" });
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    await expect.element(dialog()).toHaveFocus();

    openRowContextMenu("claude");
    await userEvent.click(page.getByRole("menuitem", { name: "Show process tree", exact: true }));
    await expect.element(dialog().getByText("Process tree · claude (PID 101)")).toBeVisible();

    const row = rowByProgram("t3-server");
    row.scrollIntoView({ block: "center" });
    const bounds = row.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const startX = Math.round(bounds.left + 20);
    const startY = Math.round(bounds.top + bounds.height / 2);

    const events = new AbortController();
    using _listeners = { [Symbol.dispose]: () => events.abort() };
    const captureOptions = { capture: true, signal: events.signal };
    let trustedContextMenu = false;
    document.addEventListener(
      "contextmenu",
      (event) => {
        if (row.contains(event.target as Node)) trustedContextMenu = event.isTrusted;
      },
      captureOptions,
    );
    // Isolate the browser-generated contextmenu event from the right-button press used to trigger it.
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (event.button !== 2) return;
        event.stopImmediatePropagation();
        event.preventDefault();
      },
      captureOptions,
    );
    document.addEventListener(
      "mousedown",
      (event) => {
        if (event.button === 2) event.preventDefault();
      },
      captureOptions,
    );

    let firstMenu: Element | null;
    {
      using _timers = fakeTimers();
      row.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          isPrimary: true,
          pointerId: 3,
          pointerType: "touch",
          clientX: startX,
          clientY: startY,
        }),
      );
      await act(() => vi.advanceTimersByTime(500));
      firstMenu = document.querySelector('[data-context-menu="true"]');
      expect(firstMenu).not.toBeNull();
      // Advance past contextMenuFallback's next animation frame so contextmenu dismissal is armed.
      await act(() => vi.advanceTimersByTime(50));
    }

    for (const [type, buttons] of [
      ["mousePressed", 2],
      ["mouseReleased", 0],
    ] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        button: "right",
        buttons,
        clickCount: 1,
        x: Math.round(bounds.right - 20) + frame.left,
        y: startY + frame.top,
      });
    }

    const replacementMenu = document.querySelector('[data-context-menu="true"]');
    expect(trustedContextMenu).toBe(true);
    expect(replacementMenu).not.toBeNull();
    expect(replacementMenu).not.toBe(firstMenu);
    expect(row.getAttribute("aria-expanded")).toBe("true");

    // A synthetic click from the touch release must still be suppressed.
    await act(() => {
      row.click();
    });
    expect(row.getAttribute("aria-expanded")).toBe("true");

    await expect.element(dialog().getByText("claude", { exact: true })).toBeVisible();
    dismissContextMenu(false);
    await act(async () => {
      await Promise.resolve();
    });
    await dialog().getByText("t3-server", { exact: true }).click();
    await expect.element(dialog().getByText("claude", { exact: true })).not.toBeInTheDocument();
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
});
