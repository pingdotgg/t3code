import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  DispatchPairError,
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSeat,
  type HostResourcesSnapshot,
  type RefereePresent,
  type RefereeStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../../test/render";
import { useRightPanelStore } from "../../../rightPanelStore";
import { toastManager } from "../../ui/toast";
import { PairCard } from "./PairCard";

const environmentId = EnvironmentId.make("devbox-env");
const planner = ThreadId.make("planner-chat");
const driverThread = ThreadId.make("thread:dp-pair:notes-ux:driver");
const supervisorThread = ThreadId.make("thread:dp-pair:notes-ux:supervisor");
const GiB = 1024 ** 3;
const NOW = new Date("2026-12-04T15:00:00.000Z");

const state = vi.hoisted(() => ({
  presentationsAtom: Symbol("presentationsAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
  refereeAtom: Symbol("refereeAtom"),
  permissionAtoms: Object.fromEntries(
    ["setSupervision", "checkIn", "stop", "settle", "raiseCeiling", "answerDecision"].map(
      (label) => [label, Symbol(label)],
    ),
  ) as Record<string, symbol>,
  denied: new Set<string>(),
  machine: "devbox",
  phase: "connected",
  os: "linux",
  sample: null as unknown,
  referee: { _tag: "Initial", waiting: true } as {
    _tag: string;
    value?: unknown;
    waiting?: boolean;
  },
  pressure: undefined as unknown,
  shells: new Map<string, unknown>(),
  commands: {} as Record<string, (input: unknown) => Promise<unknown>>,
  confirm: (_message: string, _options?: unknown) => Promise.resolve(true),
  navigate: (_target: unknown) => {},
}));

vi.mock("./pairState", () => {
  const command = (label: string) => ({
    label,
    permissionAtom: () => state.permissionAtoms[label],
  });
  return {
    dispatchPairAtoms: {
      setSupervision: command("setSupervision"),
      checkIn: command("checkIn"),
      stop: command("stop"),
      settle: command("settle"),
      raiseCeiling: command("raiseCeiling"),
      answerDecision: command("answerDecision"),
    },
  };
});
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { label: string }) =>
    (input: unknown): Promise<unknown> =>
      state.commands[command.label]!(input),
}));
vi.mock("../../../localApi", () => ({
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("../V2LifecycleRow", () => ({
  EnvironmentSubagentAvatar: () => <span data-avatar="" className="inline-block size-6" />,
}));
vi.mock("../../../rpc/referee", () => ({ refereeStatusAtomFamily: () => state.refereeAtom }));
vi.mock("../../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: state.presentationsAtom,
    },
  };
});
vi.mock("../../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: () => state.resourcesAtom,
    },
  };
});
vi.mock("../../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/entities")>()),
  useServerConfigs: () => new Map([[environmentId, { hostPressure: state.pressure }]]),
  useThreadShell: (ref: { threadId: string } | null) =>
    ref === null ? null : (state.shells.get(ref.threadId) ?? null),
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      const command = Object.keys(state.permissionAtoms).find(
        (label) => state.permissionAtoms[label] === atom,
      );
      if (command !== undefined) return !state.denied.has(command);
      if (atom === state.resourcesAtom) {
        return state.sample === null
          ? { _tag: "Initial", waiting: true }
          : { _tag: "Success", value: state.sample, waiting: false };
      }
      if (atom === state.refereeAtom) return state.referee;
      if (atom === state.presentationsAtom) {
        const presentations = new Map([
          [
            environmentId,
            {
              entry: { target: { label: state.machine } },
              connection: { phase: state.phase },
              serverConfig: { environment: { platform: { os: state.os } } },
            },
          ],
        ]);
        return select ? select(presentations) : presentations;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    },
  };
});

function seat(role: DispatchPairSeat["role"], overrides: Partial<DispatchPairSeat> = {}) {
  return {
    role,
    threadId: role === "driver" ? driverThread : supervisorThread,
    model: role === "driver" ? "Sonnet 5.5" : "Opus 5.5",
    status: "active",
    since: "2026-12-04T12:30:00.000Z",
    step:
      role === "driver"
        ? "Running the gate for notes-ux-attach"
        : "Last check-in 12 min ago: on track",
    spendUsd: role === "driver" ? 61 : 23,
    ...overrides,
  } satisfies DispatchPairSeat;
}

type PairOverrides = Omit<Partial<DispatchPair>, "progress" | "spend" | "supervision"> & {
  readonly progress?: Partial<DispatchPair["progress"]>;
  readonly spend?: Partial<DispatchPair["spend"]>;
  readonly supervision?: Partial<DispatchPair["supervision"]>;
};

function pair(overrides: PairOverrides = {}): DispatchPair {
  const { progress, spend, supervision, ...rest } = overrides;
  return {
    initiative: "notes-ux",
    title: "Notes UX",
    environmentId,
    parentThreadId: planner,
    dir: "/work/notes-ux",
    generation: 1,
    lifecycle: "running",
    stateReason: "",
    startedAt: "2026-12-04T12:30:00.000Z",
    closedAt: null,
    start: {
      ceilingUsd: 600,
      driverModel: "Sonnet 5.5",
      supervisorModel: "Opus 5.5",
      permissionMode: "auto",
      dir: "/work/notes-ux",
      statusPath: "",
      donePath: "",
      handoffPath: "",
    },
    progress: {
      wave: 2,
      wavesTotal: 4,
      partsMerged: 3,
      partsTotal: 7,
      partsRunning: 1,
      ...progress,
    },
    spend: {
      totalUsd: 84,
      ceilingUsd: 600,
      fraction: 0.14,
      nearCeiling: false,
      atCeiling: false,
      costState: "final",
      wavesUsd: 84,
      bySeat: { driver: 61, supervisor: 23 },
      ...spend,
    },
    supervision: {
      paused: false,
      lastCheckinAt: null,
      lastWakeAt: null,
      nextDigestAt: null,
      wakePending: false,
      ...supervision,
    },
    restart: { seenAt: null, reconciledAt: null },
    seats: [seat("driver"), seat("supervisor")],
    attention: [],
    decisions: [],
    notes: [],
    pendingIntents: 0,
    notNow: false,
    updatedAt: "2026-12-04T14:59:00.000Z",
    ...rest,
  };
}

const runningShell = (activityStartedAt: string) => ({
  runtime: { status: "running", activityStartedAt, lastError: null },
  latestRun: null,
  modelSelection: { instanceId: "claude" },
});
const idleShell = {
  runtime: { status: "completed", lastError: null },
  latestRun: null,
  modelSelection: { instanceId: "claude" },
};

const sample = (cpu: number, totalGiB: number, availableGiB: number) =>
  ({
    sampledAt: 1,
    cpuUtilization: cpu,
    cpuCount: 8,
    totalMemoryBytes: totalGiB * GiB,
    availableMemoryBytes: availableGiB * GiB,
  }) as HostResourcesSnapshot;

function present(
  overrides: {
    running?: number;
    gates?: number;
    queued?: number;
    position?: number;
    jobKind?: string;
  } = {},
): RefereePresent {
  const { running = 0, gates = running, queued = 0, position = 1, jobKind = "gate" } = overrides;
  return {
    status: "present",
    mode: { name: "3", kind: "full", held: false, reason: "auto", admitJobs: true },
    memory: { budgetBytes: 16 * GiB, freeBytes: 3 * GiB },
    runningCount: running,
    runningGateCount: gates,
    running: [],
    queuedCount: queued,
    queue:
      queued === 0
        ? []
        : [
            {
              id: "head",
              kind: jobKind,
              sessionLabel: "rucode",
              cwd: "/work/notes-ux",
              position,
              blocking: "memory",
              reason: "waiting for memory",
              enqueuedAt: "2026-12-04T14:58:00.000Z",
            },
          ],
  };
}

const answerReferee = (status: RefereeStatus) => {
  state.referee = { _tag: "Success", value: status };
};

const ok = () => Promise.resolve(AsyncResult.success({ ok: true, coalesced: false }));

let calls: Array<{ readonly command: string; readonly input: unknown }> = [];

function resetState() {
  state.denied.clear();
  state.machine = "devbox";
  state.phase = "connected";
  state.os = "linux";
  state.sample = sample(0.34, 60, 38);
  state.referee = { _tag: "Initial", waiting: true };
  state.pressure = undefined;
  state.shells = new Map<string, unknown>([
    [driverThread, runningShell("2026-12-04T14:20:00.000Z")],
    [supervisorThread, idleShell],
  ]);
  calls = [];
  state.commands = Object.fromEntries(
    ["setSupervision", "checkIn", "stop", "settle", "raiseCeiling", "answerDecision"].map(
      (label) => [
        label,
        (input: unknown) => {
          calls.push({ command: label, input });
          return ok();
        },
      ],
    ),
  );
  state.confirm = () => Promise.resolve(true);
  state.navigate = () => {};
}

async function renderCard(value: DispatchPair, container?: HTMLElement) {
  return await render(
    <PairCard environmentId={environmentId} pair={value} />,
    container ? { container } : {},
  );
}

type Rendered = Awaited<ReturnType<typeof renderCard>>;

const partsOf = (element: Element | null) =>
  Array.from(
    element?.querySelectorAll("[data-line-part]") ?? [],
    (part) => part.lastElementChild?.textContent,
  ).join(" · ");
const footer = (screen: Rendered) => screen.container.querySelector("[data-pair-load-footer]");
const seatRow = (screen: Rendered, role: "driver" | "supervisor") =>
  screen.container.querySelector<HTMLElement>(`[data-seat="${role}"]`);
const statusText = (screen: Rendered, role: "driver" | "supervisor") =>
  Array.from(
    seatRow(screen, role)?.querySelector("[data-seat-status]")?.children ?? [],
    (child) => child.textContent,
  )
    .filter((text) => text !== "")
    .join(" ");
const detailText = (screen: Rendered, role: "driver" | "supervisor") =>
  seatRow(screen, role)?.querySelector("[data-seat-detail]")?.textContent;

async function openMenu() {
  await page.getByRole("button", { name: "notes-ux pair actions" }).click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  return page.getByRole("menuitem");
}

describe("PairCard", () => {
  it("shows a running pair's progress, spend and seats (scene 1)", async () => {
    resetState();
    using _timers = fakeTimers();
    vi.setSystemTime(NOW);
    await using screen = await renderCard(pair());

    expect(screen.container.querySelector("[data-pair-slug]")?.textContent).toBe("notes-ux");
    expect(partsOf(screen.container.querySelector("[data-pair-progress]"))).toBe(
      "Wave 2 of 4 · 3 of 7 parts merged · 2h 30m",
    );
    expect(screen.container.querySelector("[data-pair-spend]")?.textContent).toBe("$84 of $600");
    expect(screen.container.querySelector("[data-pair-spend-note]")).toBeNull();

    expect(statusText(screen, "driver")).toBe("Working 40m");
    expect(detailText(screen, "driver")).toBe("$61 · Running the gate for notes-ux-attach");
    expect(statusText(screen, "supervisor")).toBe("Idle");
    expect(detailText(screen, "supervisor")).toBe("$23 · Last check-in 12 min ago: on track");
    expect(footer(screen)).not.toBeNull();
  });

  it("describes each seat with role, status, model and machine (scene F2)", async () => {
    resetState();
    using _timers = fakeTimers();
    vi.setSystemTime(NOW);
    await using screen = await renderCard(pair());

    expect(seatRow(screen, "driver")?.getAttribute("aria-label")).toBe(
      "Driver · Working 40m · Sonnet 5.5 on devbox",
    );
    expect(seatRow(screen, "supervisor")?.getAttribute("aria-label")).toBe(
      "Supervisor · Idle · Opus 5.5 on devbox",
    );
  });

  it("shows the seat's description in its tooltip", async () => {
    resetState();
    await using screen = await renderCard(pair());
    await page.elementLocator(seatRow(screen, "supervisor")!).hover();
    await expect
      .element(page.getByText("Supervisor · Idle · Opus 5.5 on devbox", { exact: true }))
      .toBeVisible();
  });

  it.each([
    ["near", { totalUsd: 546, fraction: 0.91, nearCeiling: true }, "91% of ceiling"],
    ["reached", { totalUsd: 600, fraction: 1, atCeiling: true }, "Ceiling reached"],
  ] as const)("warns when spend is %s the ceiling (scenes B3, B4)", async (_, spend, note) => {
    resetState();
    await using screen = await renderCard(pair({ spend }));
    const element = screen.container.querySelector("[data-pair-spend-note]");
    expect(element?.textContent).toBe(note);
    expect(element?.classList.contains("text-warning-foreground")).toBe(true);
  });

  it.each([
    ["at the ceiling", pair({ spend: { totalUsd: 600, fraction: 1, atCeiling: true } })],
    ["stopped", pair({ lifecycle: "stopped", closedAt: "2026-12-04T14:00:00.000Z" })],
    [
      "finished",
      pair({
        lifecycle: "settled",
        closedAt: "2026-12-04T14:00:00.000Z",
        progress: { wave: 4, partsMerged: 7, partsRunning: 0 },
      }),
    ],
  ])("hides the machine footer when %s (scenes A6, 5-finished, B4)", async (_, value) => {
    resetState();
    answerReferee(present({ running: 1 }));
    await using screen = await renderCard(value);
    expect(footer(screen)).toBeNull();
  });
});

describe("PairLoadFooter", () => {
  it("reads machine, referee mode, CPU, memory and the running gate (scene C1)", async () => {
    resetState();
    answerReferee(present({ running: 1 }));
    await using screen = await renderCard(pair());
    expect(partsOf(footer(screen))).toBe(
      "devbox · Full machine · CPU 34% · 22 of 60 GB · 1 gate running",
    );
    expect(footer(screen)?.classList.contains("text-muted-foreground")).toBe(true);
    expect(footer(screen)?.classList.contains("text-warning-foreground")).toBe(false);
  });

  it("names a Mac's sleep and leaves out an absent referee (scene E4)", async () => {
    resetState();
    state.machine = "MacBook Pro";
    state.os = "darwin";
    state.sample = sample(0.22, 16, 7);
    answerReferee({ status: "absent", reason: "mac" });
    await using screen = await renderCard(pair());
    expect(partsOf(footer(screen))).toBe(
      "MacBook Pro · Stops when this Mac sleeps · CPU 22% · 9 of 16 GB",
    );
  });

  it.each([
    ["gate", 1, "Gate queued, next in line"],
    ["gate", 3, "Gate queued behind 2 jobs"],
    ["gate", 2, "Gate queued behind 1 job"],
    ["build", 1, "Job queued, next in line"],
    ["build", 3, "Job queued behind 2 jobs"],
  ])("warns about a queued %s at position %i (scenes C2, C3)", async (jobKind, position, text) => {
    resetState();
    answerReferee(present({ running: 1, queued: position, position, jobKind }));
    await using screen = await renderCard(pair());
    expect(partsOf(footer(screen))).toBe(`devbox · Full machine · CPU 34% · 22 of 60 GB · ${text}`);
    expect(footer(screen)?.classList.contains("text-warning-foreground")).toBe(true);
    expect(footer(screen)?.querySelector("svg.lucide-triangle-alert")).not.toBeNull();
  });

  it("warns when the host is under pressure with nothing queued", async () => {
    resetState();
    answerReferee(present({ running: 1 }));
    state.pressure = { memory: "elevated", cpu: "none", io: "none", disk: "none" };
    await using screen = await renderCard(pair());
    expect(footer(screen)?.classList.contains("text-warning-foreground")).toBe(true);
    expect(partsOf(footer(screen))).toContain("1 gate running");
  });

  it.each(["Initial", "Failure"])(
    "shows the parts it has while the referee is %s, then fills in the same line",
    async (tag) => {
      resetState();
      state.referee = { _tag: tag };
      state.sample = null;
      await using screen = await renderCard(pair());
      const line = footer(screen);
      expect(partsOf(line)).toBe("devbox");

      state.sample = sample(0.34, 60, 38);
      await screen.rerender(<PairCard environmentId={environmentId} pair={pair()} />);
      expect(partsOf(footer(screen))).toBe("devbox · CPU 34% · 22 of 60 GB");

      answerReferee(present({ running: 2 }));
      await screen.rerender(<PairCard environmentId={environmentId} pair={pair()} />);
      expect(partsOf(footer(screen))).toBe(
        "devbox · Full machine · CPU 34% · 22 of 60 GB · 2 gates running",
      );
      expect(footer(screen)).toBe(line);
    },
  );

  it("leaves out an unreadable referee", async () => {
    resetState();
    answerReferee({ status: "unreadable" });
    await using screen = await renderCard(pair());
    expect(partsOf(footer(screen))).toBe("devbox · CPU 34% · 22 of 60 GB");
  });

  it("shows only the machine while its environment is disconnected", async () => {
    resetState();
    state.phase = "backoff";
    answerReferee(present({ running: 1, queued: 1 }));
    await using screen = await renderCard(pair());
    expect(partsOf(footer(screen))).toBe("devbox");
    expect(footer(screen)?.classList.contains("text-muted-foreground")).toBe(true);
  });
});

describe("PairCard at narrow widths", () => {
  async function renderAt(width: number) {
    const container = document.createElement("div");
    container.style.width = `${width}px`;
    answerReferee(present({ running: 1, queued: 3, position: 3 }));
    state.machine = "devbox-with-a-long-name";
    return await renderCard(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
      container,
    );
  }

  it("restacks at 262px with nothing clipped and both role names whole (scenes F6, F8)", async () => {
    resetState();
    await using screen = await renderAt(262);
    const clipped = Array.from(screen.container.querySelectorAll<HTMLElement>("*")).filter(
      (element) => element.clientWidth > 0 && element.scrollWidth > element.clientWidth,
    );
    expect(clipped.map((element) => element.outerHTML.slice(0, 120))).toEqual([]);

    for (const role of ["driver", "supervisor"] as const) {
      const name = seatRow(screen, role)!.querySelector<HTMLElement>("[data-seat-role]")!;
      const status = seatRow(screen, role)!.querySelector<HTMLElement>("[data-seat-status]")!;
      expect(name.textContent).toBe(role === "driver" ? "Driver" : "Supervisor");
      expect(name.getBoundingClientRect().height).toBeLessThan(24);
      // Restacked: the status sits under the role instead of beside it.
      expect(status.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        name.getBoundingClientRect().bottom,
      );
    }
  });

  it("keeps the status beside the role when the card is wide", async () => {
    resetState();
    await using screen = await renderAt(640);
    const name = seatRow(screen, "driver")!.querySelector<HTMLElement>("[data-seat-role]")!;
    const status = seatRow(screen, "driver")!.querySelector<HTMLElement>("[data-seat-status]")!;
    expect(status.getBoundingClientRect().top).toBeLessThan(name.getBoundingClientRect().bottom);
  });
});

describe("PairMenu", () => {
  it("lists the controls in order with Settle waiting until it stops (scene A1)", async () => {
    resetState();
    await using _screen = await renderCard(pair());
    const items = await openMenu();
    expect(items.elements().map((item) => item.textContent)).toEqual([
      "Pause supervision",
      "Check in now",
      "Stop pair",
      "Settle pairAfter it stops",
      "Message supervisor",
    ]);
    expect(items.elements()[3]?.getAttribute("aria-disabled")).toBe("true");
    expect(items.elements()[2]?.getAttribute("aria-disabled")).toBeNull();
  });

  it("offers Resume supervision first while supervision is paused (scene A5)", async () => {
    resetState();
    await using _screen = await renderCard(pair({ supervision: { paused: true } }));
    const items = await openMenu();
    expect(items.elements()[0]?.textContent).toBe("Resume supervision");
    await page.getByRole("menuitem", { name: "Resume supervision" }).click();
    await vi.waitFor(() =>
      expect(calls).toEqual([
        {
          command: "setSupervision",
          input: { environmentId, input: { slug: "notes-ux", paused: false } },
        },
      ]),
    );
  });

  it("pauses supervision for the pair's slug", async () => {
    resetState();
    await using _screen = await renderCard(pair());
    await openMenu();
    await page.getByRole("menuitem", { name: "Pause supervision" }).click();
    await vi.waitFor(() =>
      expect(calls).toEqual([
        {
          command: "setSupervision",
          input: { environmentId, input: { slug: "notes-ux", paused: true } },
        },
      ]),
    );
  });

  it("offers only Settle once the pair has stopped", async () => {
    resetState();
    await using _screen = await renderCard(
      pair({ lifecycle: "stopped", closedAt: "2026-12-04T14:00:00.000Z" }),
    );
    const items = await openMenu();
    expect(items.elements().map((item) => item.textContent)).toEqual([
      "Settle pair",
      "Message supervisor",
    ]);
    await page.getByRole("menuitem", { name: "Settle pair" }).click();
    await vi.waitFor(() =>
      expect(calls).toEqual([
        { command: "settle", input: { environmentId, input: { slug: "notes-ux" } } },
      ]),
    );
  });

  const settleWaits = "Settle pairAfter it stops";
  it.each([
    ["setSupervision", pair(), ["Pause supervision", settleWaits]],
    [
      "setSupervision",
      pair({ supervision: { paused: true } }),
      ["Resume supervision", "Check in now", settleWaits],
    ],
    ["checkIn", pair(), ["Check in now", settleWaits]],
    ["stop", pair(), ["Stop pair", settleWaits]],
    [
      "settle",
      pair({ lifecycle: "stopped", closedAt: "2026-12-04T14:00:00.000Z" }),
      ["Settle pair"],
    ],
  ] as const)(
    "without the %s permission disables only that control and what the pair already holds back",
    async (command, value, expected) => {
      resetState();
      state.denied.add(command);
      await using _screen = await renderCard(value);
      const items = await openMenu();
      expect(
        items
          .elements()
          .filter((item) => item.getAttribute("aria-disabled") === "true")
          .map((item) => item.textContent),
      ).toEqual(expected);
    },
  );

  it("asks nothing and runs nothing when Stop pair is chosen without its permission", async () => {
    resetState();
    const confirm = vi.fn(() => Promise.resolve(true));
    state.confirm = confirm;
    state.denied.add("stop");
    await using _screen = await renderCard(pair());
    await openMenu();
    const stop = page.getByRole("menuitem", { name: "Stop pair" }).element() as HTMLElement;
    await act(() => stop.click());
    expect(confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("opens the supervisor thread from Message supervisor", async () => {
    resetState();
    const navigate = vi.fn();
    state.navigate = navigate;
    await using _screen = await renderCard(pair());
    await openMenu();
    await page.getByRole("menuitem", { name: "Message supervisor" }).click();
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: supervisorThread },
    });
  });
});

describe("Stop pair", () => {
  const stopCalls = () => calls.filter((call) => call.command === "stop");

  it("asks first, naming merged parts, parts that won't start and the spend (scene A4)", async () => {
    resetState();
    const confirm = vi.fn((_message: string, _options?: unknown) => Promise.resolve(false));
    state.confirm = confirm;
    await using _screen = await renderCard(pair());
    await openMenu();
    await page.getByRole("menuitem", { name: "Stop pair" }).click();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm.mock.calls[0]?.[0]).toBe(
      [
        "Stop the notes-ux pair?",
        "The driver stops now; parts that are running keep their branches. 3 merged parts stay merged and 3 parts won't start. The supervisor stops checking in. $84 of the $600 ceiling is spent so far.",
      ].join("\n"),
    );
    expect(confirm.mock.calls[0]?.[1]).toMatchObject({ variant: "destructive" });
    expect(stopCalls()).toEqual([]);
  });

  it.each([
    [3, true],
    [6, true],
    [7, false],
  ])("stops with %i of 7 parts merged and abandon %s once confirmed", async (merged, abandon) => {
    resetState();
    await using _screen = await renderCard(
      pair({ progress: { partsMerged: merged, partsRunning: merged === 7 ? 0 : 1 } }),
    );
    await openMenu();
    await page.getByRole("menuitem", { name: "Stop pair" }).click();
    await vi.waitFor(() =>
      expect(stopCalls()).toEqual([
        {
          command: "stop",
          input: {
            environmentId,
            input: { slug: "notes-ux", reason: "Stopped from RuCode", abandon },
          },
        },
      ]),
    );
  });

  it("shows dp's message when dispatch refuses", async () => {
    resetState();
    using add = vi.spyOn(toastManager, "add");
    state.commands.stop = () =>
      Promise.resolve(
        AsyncResult.failure(
          Cause.fail(
            new DispatchPairError({
              reason: "refused",
              dpCode: "E_LOCKED",
              dpReason: "locked",
              message: "notes-ux is locked by another operator",
            }),
          ),
        ),
      );
    await using _screen = await renderCard(pair());
    await openMenu();
    await page.getByRole("menuitem", { name: "Stop pair" }).click();
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      type: "error",
      description: "notes-ux is locked by another operator",
    });
  });

  it("says RuCode couldn't confirm when the outcome is unknown", async () => {
    resetState();
    using add = vi.spyOn(toastManager, "add");
    state.commands.stop = () =>
      Promise.resolve(
        AsyncResult.failure(Cause.fail({ _tag: "RpcClientError", message: "socket closed" })),
      );
    await using _screen = await renderCard(pair());
    await openMenu();
    await page.getByRole("menuitem", { name: "Stop pair" }).click();
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0]?.[0]).toMatchObject({
      title: "RuCode couldn't confirm that.",
      description: "The card updates when dispatch reports it.",
    });
  });
});

describe("PairSeatRow", () => {
  it("opens the seat in the right panel on click and in the main view with the modifier", async () => {
    resetState();
    using openThread = vi.spyOn(useRightPanelStore.getState(), "openThread");
    const navigate = vi.fn();
    state.navigate = navigate;
    await using screen = await renderCard(pair());

    await act(() => seatRow(screen, "driver")!.click());
    expect(openThread).toHaveBeenCalledWith(scopeThreadRef(environmentId, planner), driverThread);
    expect(navigate).not.toHaveBeenCalled();

    await act(() =>
      seatRow(screen, "driver")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, metaKey: true, ctrlKey: true }),
      ),
    );
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: driverThread },
    });
    expect(openThread).toHaveBeenCalledTimes(1);
  });

  it("shows a seat dp is still launching as Starting, then opens it once its thread arrives", async () => {
    resetState();
    const launching = pair({
      seats: [
        seat("driver", { threadId: null, status: "launching", step: "", spendUsd: 0 }),
        seat("supervisor"),
      ],
    });
    await using screen = await renderCard(launching);
    expect(statusText(screen, "driver")).toBe("Starting");
    expect(seatRow(screen, "driver")?.tagName).toBe("DIV");
    expect(seatRow(screen, "driver")?.getAttribute("aria-label")).toBeNull();

    await screen.rerender(
      <PairCard
        environmentId={environmentId}
        pair={pair({ seats: [seat("driver", { status: "launching" }), seat("supervisor")] })}
      />,
    );
    expect(seatRow(screen, "driver")?.tagName).toBe("BUTTON");
    expect(seatRow(screen, "driver")?.getAttribute("aria-label")).toBe(
      "Driver · Starting · Sonnet 5.5 on devbox",
    );
  });

  it("shows $0 and no detail for a seat with no step or spend yet", async () => {
    resetState();
    await using screen = await renderCard(
      pair({ seats: [seat("driver"), seat("supervisor", { step: "", spendUsd: 0 })] }),
    );
    expect(detailText(screen, "supervisor")).toBe("$0");
  });

  it("shows an open decision on the supervisor row (scene 4)", async () => {
    resetState();
    await using screen = await renderCard(
      pair({
        decisions: [
          {
            id: "d1",
            question: "Keep the old notes table?",
            options: [
              { key: "keep", label: "Keep it" },
              { key: "drop", label: "Drop it" },
            ],
            needsPerson: true,
            recommended: "drop",
            raisedAt: "2026-12-04T14:50:00.000Z",
          },
        ],
      }),
    );
    expect(statusText(screen, "supervisor")).toBe("Decision");
    expect(detailText(screen, "supervisor")).toBe("$23 · Keep the old notes table?");
  });
});
