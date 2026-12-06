import "~/index.css";

import {
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSeat,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const shells = vi.hoisted(() => new Map<string, unknown>());
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: ((ref: ScopedThreadRef | null) =>
    ref === null ? null : (shells.get(ref.threadId) ?? null)) as never,
}));

import { isMacPlatform } from "~/lib/utils";
import { render } from "../../../../test/render";
import { PairSeatSwitcher } from "./PairSeatSwitcher";

const environmentId = EnvironmentId.make("environment");
const planner = ThreadId.make("planner-chat");
const driver = ThreadId.make("thread:dp-pair:notes-ux:driver");
const supervisor = ThreadId.make("thread:dp-pair:notes-ux:supervisor");

function seat(role: DispatchPairSeat["role"], overrides: Partial<DispatchPairSeat> = {}) {
  return {
    role,
    threadId: role === "driver" ? driver : supervisor,
    model: "sonnet",
    status: "active",
    since: null,
    step: "",
    spendUsd: 0,
    ...overrides,
  } satisfies DispatchPairSeat;
}

function pair(overrides: Partial<DispatchPair> = {}): DispatchPair {
  return {
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId,
    parentThreadId: planner,
    dir: "/work/notes-ux",
    generation: 1,
    lifecycle: "running",
    stateReason: "",
    startedAt: "2026-12-04T08:00:00.000Z",
    closedAt: null,
    start: {
      ceilingUsd: 600,
      driverModel: "sonnet",
      supervisorModel: "opus",
      permissionMode: "auto",
      dir: "/work/notes-ux",
      statusPath: "status.md",
      donePath: "done.md",
      handoffPath: "handoff.md",
    },
    progress: { wave: 1, wavesTotal: 2, partsMerged: 0, partsTotal: 3, partsRunning: 1 },
    spend: {
      totalUsd: 1,
      ceilingUsd: 600,
      fraction: 0,
      nearCeiling: false,
      atCeiling: false,
      costState: "final",
      wavesUsd: 0,
      bySeat: { driver: 1, supervisor: 0 },
    },
    supervision: {
      paused: false,
      lastCheckinAt: null,
      lastWakeAt: null,
      nextDigestAt: null,
      wakePending: false,
    },
    restart: { seenAt: null, reconciledAt: null },
    seats: [seat("driver"), seat("supervisor")],
    attention: [],
    decisions: [],
    notes: [],
    pendingIntents: 0,
    notNow: false,
    updatedAt: "2026-12-04T09:30:00.000Z",
    ...overrides,
  };
}

function runningDriver() {
  shells.clear();
  shells.set(driver, { runtime: { status: "running", lastError: null } });
  shells.set(supervisor, { runtime: { status: "idle", lastError: null } });
}

async function renderSwitcher(input: {
  width: number;
  pair?: DispatchPair;
  currentThreadId?: ThreadId;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  return render(
    <div className="@container/thread-header" style={{ width: `${input.width}px` }}>
      <PairSeatSwitcher
        environmentId={environmentId}
        pair={input.pair ?? pair()}
        currentThreadId={input.currentThreadId ?? driver}
        onOpenThread={input.onOpenThread ?? (() => {})}
      />
    </div>,
  );
}

function svgIn(element: Element, icon: string): SVGElement {
  const svg = element.querySelector<SVGElement>(`svg.lucide-${icon}`);
  if (svg === null) throw new Error(`no ${icon} icon`);
  return svg;
}

describe("PairSeatSwitcher", () => {
  it("names the three seats, presses the open one and marks each seat's status", async () => {
    runningDriver();
    await using screen = await renderSwitcher({ width: 1440 });

    const group = screen.getByRole("group", { name: "Seat" });
    await expect.element(group).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Plan", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    const driverToggle = screen.getByRole("button", { name: "Driver · Working" });
    await expect.element(driverToggle).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "Supervisor", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    expect(svgIn(driverToggle.element(), "circle-dashed").getAttribute("class")).toContain(
      "text-info-foreground",
    );
  });

  it.each([
    { name: "a decision", overrides: { decisions: [decision()] }, words: "Decision" },
    {
      name: "a failed seat",
      overrides: { seats: [seat("driver"), seat("supervisor", { status: "failed" })] },
      words: "Failed",
    },
    {
      name: "a paused seat",
      overrides: { seats: [seat("driver"), seat("supervisor", { status: "paused" })] },
      words: "Paused",
    },
  ])("shows the supervisor's marker for $name", async ({ overrides, words }) => {
    runningDriver();
    await using screen = await renderSwitcher({ width: 1440, pair: pair(overrides) });

    await expect
      .element(screen.getByRole("button", { name: `Supervisor · ${words}` }))
      .toBeVisible();
  });

  it.each([
    { status: "late", icon: "clock-alert", words: "Late" },
    { status: "stopped", icon: "circle-stop", words: "Stopped" },
    { status: "paused", icon: "circle-dot-dashed", words: "Paused" },
  ] as const)("gives a $words seat its own glyph", async ({ status, icon, words }) => {
    runningDriver();
    await using screen = await renderSwitcher({
      width: 1440,
      pair: pair({ seats: [seat("driver"), seat("supervisor", { status })] }),
    });

    const toggle = screen.getByRole("button", { name: `Supervisor · ${words}` });
    expect(svgIn(toggle.element(), icon)).toBeTruthy();
  });

  it("opens the seat a person picks and stays put on the open one", async () => {
    runningDriver();
    const onOpenThread = vi.fn();
    await using screen = await renderSwitcher({ width: 1440, onOpenThread });

    await screen.getByRole("button", { name: "Driver · Working" }).click();
    expect(onOpenThread).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Supervisor", exact: true }).click();
    await screen.getByRole("button", { name: "Plan", exact: true }).click();
    expect(onOpenThread.mock.calls).toEqual([[supervisor], [planner]]);
  });

  it("disables a seat with no thread yet and marks it Starting", async () => {
    runningDriver();
    const onOpenThread = vi.fn();
    await using screen = await renderSwitcher({
      width: 1440,
      pair: pair({
        seats: [seat("driver"), seat("supervisor", { threadId: null, status: "launching" })],
      }),
      onOpenThread,
    });

    const starting = screen.getByRole("button", { name: "Supervisor · Starting" });
    await expect.element(starting).toBeDisabled();
    expect(svgIn(starting.element(), "circle-dashed")).toBeTruthy();
  });

  it("disables a seat dp has not listed yet", async () => {
    runningDriver();
    await using screen = await renderSwitcher({
      width: 1440,
      currentThreadId: planner,
      pair: pair({ seats: [] }),
    });

    await expect.element(screen.getByRole("button", { name: "Driver · Starting" })).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Supervisor · Starting" }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Plan", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
  });

  // 36rem, 32rem and 28rem at the default 16px root size.
  it.each([
    { width: 1440, markers: true, icons: true, folded: false },
    { width: 576, markers: true, icons: true, folded: false },
    { width: 575, markers: false, icons: true, folded: false },
    { width: 520, markers: false, icons: true, folded: false },
    { width: 512, markers: false, icons: true, folded: false },
    { width: 511, markers: false, icons: false, folded: false },
    { width: 480, markers: false, icons: false, folded: false },
    { width: 448, markers: false, icons: false, folded: false },
    { width: 447, markers: false, icons: false, folded: true },
    { width: 420, markers: false, icons: false, folded: true },
  ])(
    "at $width px shows markers=$markers icons=$icons folded=$folded",
    async ({ width, markers, icons, folded }) => {
      runningDriver();
      await using screen = await renderSwitcher({ width });

      const group = screen.getByRole("group", { name: "Seat", includeHidden: true });
      const trigger = screen.getByRole("button", { name: "Seat: Driver", includeHidden: true });
      if (folded) {
        await expect.element(group).not.toBeVisible();
        await expect.element(trigger).toBeVisible();
        return;
      }
      await expect.element(trigger).not.toBeVisible();
      await expect.element(group).toBeVisible();
      const driverToggle = screen.getByRole("button", { name: "Driver · Working" }).element();
      const marker = svgIn(driverToggle, "circle-dashed");
      const icon = svgIn(driverToggle, "hard-hat");
      if (markers) await expect.element(marker).toBeVisible();
      else await expect.element(marker).not.toBeVisible();
      if (icons) await expect.element(icon).toBeVisible();
      else await expect.element(icon).not.toBeVisible();
      for (const name of ["Plan", "Driver", "Supervisor"]) {
        const toggle = [...group.element().querySelectorAll("button")].find((button) =>
          button.textContent?.startsWith(name),
        );
        expect(toggle?.textContent).toBe(name);
        expect(toggle!.scrollWidth).toBeLessThanOrEqual(toggle!.clientWidth);
      }
    },
  );

  it("marks the folded trigger with another seat's state and names it", async () => {
    runningDriver();
    await using screen = await renderSwitcher({
      width: 420,
      pair: pair({ seats: [seat("driver"), seat("supervisor", { status: "failed" })] }),
    });

    const trigger = screen.getByRole("button", { name: "Seat: Driver · Supervisor · Failed" });
    await expect.element(trigger).toBeVisible();
    expect(svgIn(trigger.element(), "circle-alert").getAttribute("class")).toContain(
      "text-error-foreground",
    );
  });

  it("marks the folded trigger for a supervisor's decision", async () => {
    runningDriver();
    await using screen = await renderSwitcher({
      width: 420,
      pair: pair({ decisions: [decision()] }),
    });

    const trigger = screen.getByRole("button", { name: "Seat: Driver · Supervisor · Decision" });
    expect(svgIn(trigger.element(), "signpost")).toBeTruthy();
  });

  it("leaves the folded trigger unmarked while the other seats are idle or working", async () => {
    shells.clear();
    shells.set(driver, { runtime: { status: "idle", lastError: null } });
    shells.set(supervisor, { runtime: { status: "running", lastError: null } });
    await using screen = await renderSwitcher({ width: 420, currentThreadId: planner });

    const trigger = screen.getByRole("button", { name: "Seat: Plan", exact: true });
    await expect.element(trigger).toBeVisible();
    expect(trigger.element().querySelectorAll("svg.lucide-chevron-down")).toHaveLength(1);
    expect(trigger.element().querySelectorAll("svg")).toHaveLength(1);
  });

  it("folds into one button naming the open seat that lists the three seats", async () => {
    runningDriver();
    const onOpenThread = vi.fn();
    await using screen = await renderSwitcher({
      width: 420,
      pair: pair({
        seats: [seat("driver"), seat("supervisor", { threadId: null, status: "launching" })],
      }),
      onOpenThread,
    });

    const trigger = screen.getByRole("button", { name: "Seat: Driver · Supervisor · Starting" });
    expect(trigger.element().textContent).toBe("Driver");
    expect(trigger.element().scrollWidth).toBeLessThanOrEqual(trigger.element().clientWidth);
    await trigger.click();

    const items = page.getByRole("menuitemradio");
    await expect.element(items.nth(2)).toBeVisible();
    expect(items.elements().map((item) => item.getAttribute("aria-label"))).toEqual([
      "Plan",
      "Driver · Working",
      "Supervisor · Starting",
    ]);
    await expect
      .element(page.getByRole("menuitemradio", { name: "Driver · Working" }))
      .toHaveAttribute("aria-checked", "true");
    await expect
      .element(page.getByRole("menuitemradio", { name: "Supervisor · Starting" }))
      .toHaveAttribute("aria-disabled", "true");
    const shortcut = page.getByRole("menu").element().querySelector('[data-slot="kbd-group"]');
    expect(shortcut?.parentElement?.textContent).toMatch(/^Switch seat/);
    expect(
      [...shortcut!.querySelectorAll('[data-slot="kbd"]')].map((key) => key.textContent),
    ).toEqual(isMacPlatform(navigator.platform) ? ["⌥", "⌘", "[", "]"] : ["Ctrl", "Alt", "[", "]"]);

    await page.getByRole("menuitemradio", { name: "Plan" }).click();
    expect(onOpenThread.mock.calls).toEqual([[planner]]);
  });
});

function decision() {
  return {
    id: "d1",
    question: "Keep the old table?",
    options: [{ key: "keep", label: "Keep" }],
    needsPerson: true,
    recommended: "keep",
    raisedAt: "2026-12-04T09:10:00.000Z",
  };
}
