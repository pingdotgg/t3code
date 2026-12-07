import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSeat,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SidebarPairSeats } from "./SidebarPairSeats";

const state = vi.hoisted(() => ({
  snapshotAtom: undefined as unknown,
  shells: new Map<string, unknown>(),
}));
vi.mock("@t3tools/client-runtime/state/dispatch-pair", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/dispatch-pair")>()),
  createDispatchPairEnvironmentAtoms: () => ({ snapshot: () => state.snapshotAtom }),
}));
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useThreadShell: (ref: { threadId: string } | null) =>
    ref === null ? null : (state.shells.get(ref.threadId) ?? null),
}));

type SnapshotResult = AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>;
const snapshotAtom = Atom.make<SnapshotResult>(AsyncResult.initial(true));
state.snapshotAtom = snapshotAtom;

const environmentId = EnvironmentId.make("local");
const planner = ThreadId.make("planner-chat");
const driver = ThreadId.make("thread:dp-pair:seats:driver");
const supervisor = ThreadId.make("thread:dp-pair:seats:supervisor");

function seat(
  role: DispatchPairSeat["role"],
  threadId: ThreadId | null,
  model: string,
): DispatchPairSeat {
  return {
    role,
    threadId,
    model,
    status: "active",
    since: "2026-12-04T09:00:00.000Z",
    step: "",
    spendUsd: 0,
  };
}

function snapshotOf(seats: ReadonlyArray<DispatchPairSeat>): SnapshotResult {
  const pair = {
    initiative: "seats",
    title: "Seats",
    environmentId,
    parentThreadId: planner,
    lifecycle: "running",
    start: { driverModel: "Sonnet 5.5", supervisorModel: "Opus 5.5" },
    seats,
    attention: [],
    decisions: [],
    notes: [],
  } as unknown as DispatchPair;
  return AsyncResult.success({ status: "ready", detail: "", pairs: [pair] }) as SnapshotResult;
}

const bothSeats = () =>
  snapshotOf([seat("driver", driver, "Sonnet 5.5"), seat("supervisor", supervisor, "Opus 5.5")]);

const runningSince = (activityStartedAt: string) => ({
  runtime: {
    status: "running",
    activeRunId: null,
    activityStartedAt,
    lastError: null,
  },
  latestRun: null,
});

// 10:00:30 with the driver's run started at 09:20:00: forty minutes and thirty seconds in.
const NOW = new Date("2026-12-04T10:00:30.000Z");
const RUN_STARTED = "2026-12-04T09:20:00.000Z";

function mount(
  initial: SnapshotResult,
  props: Partial<Parameters<typeof SidebarPairSeats>[0]> = {},
) {
  const registry = AtomRegistry.make({ initialValues: [[snapshotAtom, initial]] });
  const onActivate = vi.fn();
  const rebuild = () => (
    <RegistryContext.Provider value={registry}>
      <SidebarPairSeats
        environmentId={environmentId}
        plannerThreadId={planner}
        machineLabel="devbox"
        activeThreadKey={null}
        onActivate={onActivate}
        {...props}
      />
    </RegistryContext.Provider>
  );
  return { registry, onActivate, ui: rebuild(), rebuild };
}

// The sidebar group pads its content by --sidebar-content-inset (0.5rem) on each side.
const SIDEBAR_CONTENT_INSET = 16;

const seatButtons = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-sidebar-row]"),
];

function statusBoxOf(button: HTMLElement): HTMLElement {
  return button.querySelector<HTMLElement>("span.flex-wrap") as HTMLElement;
}

/** A child is out of sight when it wrapped below the one-line box that clips it. */
function isClipped(child: Element, box: HTMLElement): boolean {
  return child.getBoundingClientRect().top >= box.getBoundingClientRect().bottom - 0.5;
}

function resetShells() {
  state.shells.clear();
  state.shells.set(driver, runningSince(RUN_STARTED));
  state.shells.set(supervisor, { runtime: null, latestRun: null });
}

it("nests a Driver and a Supervisor row named with role, status, duration, model and machine", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats());
  await using screen = await render(ui);

  const rows = seatButtons(screen.container);
  expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
    "Driver · Working 40m · Sonnet 5.5 on devbox",
    "Supervisor · Idle · Opus 5.5 on devbox",
  ]);
  expect(
    rows.map((row) =>
      row.textContent?.startsWith(row.getAttribute("aria-label")!.split(" · ")[0]!),
    ),
  ).toEqual([true, true]);
  expect(screen.container.querySelector("ul[data-slot='sidebar-menu-sub']")).not.toBeNull();
  expect(rows[0]!.querySelector("svg.lucide-hard-hat")).not.toBeNull();
  expect(rows[1]!.querySelector("svg.lucide-eye")).not.toBeNull();
});

it("shows the same words in the tooltip as in the accessible name", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats());
  await using screen = await render(ui);

  await screen.getByRole("button", { name: /^Driver/ }).hover();
  await expect
    .poll(() => document.body.textContent)
    .toContain("Driver · Working 40m · Sonnet 5.5 on devbox");
});

it("leaves the machine out of the name when the machine has no label", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats(), { machineLabel: null });
  await using screen = await render(ui);

  expect(seatButtons(screen.container)[0]!.getAttribute("aria-label")).toBe(
    "Driver · Working 40m · Sonnet 5.5",
  );
});

it("highlights only the seat that is open and opens a seat's thread on click", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui, onActivate } = mount(bothSeats(), {
    activeThreadKey: scopedThreadKey(scopeThreadRef(environmentId, supervisor)),
  });
  await using screen = await render(ui);

  const [driverRow, supervisorRow] = seatButtons(screen.container);
  expect(supervisorRow!.getAttribute("aria-current")).toBe("page");
  expect(supervisorRow!.getAttribute("data-active")).toBe("true");
  expect(driverRow!.getAttribute("aria-current")).toBeNull();
  expect(driverRow!.getAttribute("data-active")).not.toBe("true");

  await act(() => driverRow!.click());
  expect(onActivate).toHaveBeenCalledExactlyOnceWith({ environmentId, threadId: driver });
});

it.each([
  [208, { word: false, duration: false }],
  [232, { word: true, duration: false }],
  [256, { word: true, duration: true }],
])(
  "in a %s px sidebar drops the duration first, then the status word, and never the role",
  async (width, visible) => {
    resetShells();
    using _clock = fakeTimers({ now: NOW });
    const container = document.createElement("div");
    container.style.width = `${width - SIDEBAR_CONTENT_INSET}px`;
    const { ui } = mount(bothSeats());
    await using screen = await render(ui, { container });

    const row = seatButtons(screen.container)[0]!;
    const box = statusBoxOf(row);
    const [word, duration] = [...box.children].slice(1);
    expect(isClipped(word!, box)).toBe(!visible.word);
    expect(isClipped(duration!, box)).toBe(!visible.duration);

    const role = row.querySelector<HTMLElement>("span.shrink-0")!;
    expect(role.textContent).toBe("Driver");
    expect(role.getBoundingClientRect().width).toBeGreaterThanOrEqual(role.scrollWidth);
    expect(row.getBoundingClientRect().height).toBe(
      seatButtons(screen.container)[1]!.getBoundingClientRect().height,
    );
  },
);

it("keeps the seat still: nothing in a working row animates", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats());
  await using screen = await render(ui);

  const row = seatButtons(screen.container)[0]!;
  for (const element of [row, ...row.querySelectorAll("*")]) {
    expect(getComputedStyle(element).animationName).toBe("none");
  }
  expect(row.querySelector(".animate-spin, .animate-pulse")).toBeNull();
});

it("shows the pair's own seat status until the seat's thread shell loads, then adds its run state", async () => {
  resetShells();
  state.shells.delete(driver);
  using _clock = fakeTimers({ now: NOW });
  const { ui, rebuild } = mount(bothSeats());
  await using screen = await render(ui);

  const driverName = () => seatButtons(screen.container)[0]!.getAttribute("aria-label");
  expect(driverName()).toBe("Driver · Idle · Sonnet 5.5 on devbox");
  expect(seatButtons(screen.container)[0]!.textContent).not.toMatch(/\d+m/);

  state.shells.set(driver, runningSince(RUN_STARTED));
  await screen.rerender(rebuild());
  expect(driverName()).toBe("Driver · Working 40m · Sonnet 5.5 on devbox");
});

it("shows a failed run on the seat's thread as Failed", async () => {
  resetShells();
  state.shells.set(driver, {
    runtime: { status: "failed", activeRunId: null, lastError: "boom" },
    latestRun: null,
  });
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats());
  await using screen = await render(ui);

  expect(seatButtons(screen.container)[0]!.getAttribute("aria-label")).toBe(
    "Driver · Failed · Sonnet 5.5 on devbox",
  );
});

it("lists a seat that has a thread and leaves out one whose thread does not exist yet", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(
    snapshotOf([seat("driver", driver, "Sonnet 5.5"), seat("supervisor", null, "Opus 5.5")]),
  );
  await using screen = await render(ui);

  expect(seatButtons(screen.container).map((row) => row.getAttribute("aria-label"))).toEqual([
    "Driver · Working 40m · Sonnet 5.5 on devbox",
  ]);
});

it.each([
  ["the pair snapshot is still loading", AsyncResult.initial(true) as SnapshotResult],
  ["the pair snapshot failed", AsyncResult.fail("unreachable") as SnapshotResult],
  [
    "the planner has no pair",
    AsyncResult.success({ status: "ready", detail: "", pairs: [] }) as SnapshotResult,
  ],
  ["the pair has no seats yet", snapshotOf([])],
])("renders nothing while %s", async (_, initial) => {
  resetShells();
  const { ui } = mount(initial);
  await using screen = await render(ui);

  expect(screen.container.querySelector("[data-sidebar-row]")).toBeNull();
  expect(screen.container.querySelector("ul")).toBeNull();
});

it("appears when the snapshot arrives", async () => {
  resetShells();
  using _clock = fakeTimers({ now: NOW });
  const { registry, ui } = mount(AsyncResult.initial(true) as SnapshotResult);
  await using screen = await render(ui);
  expect(seatButtons(screen.container)).toHaveLength(0);

  await act(() => registry.set(snapshotAtom, bothSeats()));
  expect(seatButtons(screen.container)).toHaveLength(2);
});

it.each([
  ["approval", "Approval", { hasPendingApprovals: true }],
  ["an answer", "Input", { hasPendingUserInput: true }],
  ["a subagent's approval", "Approval", { pendingSubagentRequest: "approval" }],
])("shows a seat that waits on %s as %s, not as working", async (_name, word, waiting) => {
  resetShells();
  state.shells.set(driver, { ...runningSince(RUN_STARTED), ...waiting });
  using _clock = fakeTimers({ now: NOW });
  const { ui } = mount(bothSeats());
  await using screen = await render(ui);

  const [driverRow, supervisorRow] = seatButtons(screen.container);
  expect(driverRow?.getAttribute("aria-label")).toBe(`Driver · ${word} · Sonnet 5.5 on devbox`);
  expect(supervisorRow?.getAttribute("aria-label")).toBe("Supervisor · Idle · Opus 5.5 on devbox");
});
