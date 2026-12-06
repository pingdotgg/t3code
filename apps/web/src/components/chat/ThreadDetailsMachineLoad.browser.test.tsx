import {
  EnvironmentId,
  type HostResourcesSnapshot,
  type RefereeBlocking,
  type RefereePresent,
  type RefereeStatus,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  phase: "connected",
  sample: null as unknown,
  presentationsAtom: Symbol("presentationsAtom"),
  resourcesAtom: Symbol("resourcesAtom"),
  refereeAtom: Symbol("refereeAtom"),
  referee: { _tag: "Initial", waiting: true } as { _tag: string; value?: unknown },
}));
vi.mock("../../rpc/referee", () => ({ refereeStatusAtomFamily: () => state.refereeAtom }));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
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
vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useServerConfigs: () => new Map(),
}));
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
      if (atom === state.refereeAtom) return state.referee;
      if (atom === state.presentationsAtom) {
        const presentations = new Map([[environmentId, { connection: { phase: state.phase } }]]);
        return select ? select(presentations) : presentations;
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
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
});

const withDisk = {
  ...sample(0.42),
  diskFreeBytes: 40 * GiB,
  diskTotalBytes: 100 * GiB,
} as HostResourcesSnapshot;

const answer = (status: RefereeStatus) => {
  state.referee = { _tag: "Success", value: status };
};

function present({
  mode = "3",
  kind = "full",
  held = true,
  running = 0,
  gates = running,
  queued = 0,
  position = 1,
  blocking = "mode",
  jobKind = "gate",
}: {
  mode?: string;
  kind?: RefereePresent["mode"]["kind"];
  held?: boolean;
  running?: number;
  gates?: number;
  queued?: number;
  position?: number;
  blocking?: RefereeBlocking;
  jobKind?: string;
} = {}): RefereePresent {
  return {
    status: "present",
    mode: { name: mode, kind, held, reason: "manual", admitJobs: true },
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
              cwd: "/home/dev/rucode",
              position,
              blocking,
              reason: "mode 2 admits no new jobs",
              enqueuedAt: "2026-12-03T10:22:08-06:00",
            },
          ],
  };
}

async function renderLoad() {
  state.phase = "connected";
  state.sample = withDisk;
  return await render(<ThreadDetailsMachineLoad environmentId={environmentId} />);
}

type Rendered = Awaited<ReturnType<typeof renderLoad>>;

const refereeRow = (screen: Rendered) =>
  screen.container.querySelector<HTMLElement>('[aria-label^="Referee:"]');
const rowText = (screen: Rendered) => refereeRow(screen)?.getAttribute("aria-label");
const warns = (screen: Rendered) =>
  refereeRow(screen)?.lastElementChild?.classList.contains("text-warning-foreground");
const noteText = (screen: Rendered) =>
  Array.from(screen.container.querySelectorAll("p"), (paragraph) => paragraph.textContent);
const copyButton = (screen: Rendered) =>
  screen.container.querySelector('button[aria-label="Copy command"]');

const expectOtherRows = (screen: Rendered) => {
  for (const label of ["CPU:", "Memory:", "Disk:"]) {
    expect(screen.container.querySelector(`[aria-label^="${label}"]`)).not.toBeNull();
  }
};

describe("ThreadDetailsMachineLoad referee row", () => {
  it("reads the mode and the running gate, with no note", async () => {
    answer(present({ running: 1 }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe("Referee: Full machine · 1 gate running");
    expect(warns(screen)).toBe(false);
    expect(noteText(screen)).toEqual([]);
    expect(copyButton(screen)).toBeNull();
    expect(screen.container.textContent).toMatch(/Disk.*Referee/);
  });

  it.each([
    [2, 2, "2 gates running"],
    [1, 0, "1 job running"],
    [3, 2, "3 jobs running"],
  ])("counts %i running with %i gates", async (running, gates, text) => {
    answer(present({ running, gates }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe(`Referee: Full machine · ${text}`);
  });

  it("warns about a gate waiting on a held mode and offers the command", async () => {
    answer(present({ mode: "2", kind: "no-new-jobs", queued: 1 }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe("Referee: No new jobs · 1 queued");
    expect(warns(screen)).toBe(true);
    expect(noteText(screen)).toEqual([
      "A gate is queued, next in line. It starts when the referee's mode allows new jobs.",
      "Let the referee pick the mode again:",
    ]);
    expect(screen.container.textContent).toContain("$dp referee mode set auto");
    expect(copyButton(screen)).not.toBeNull();
  });

  it("offers no command when the mode is already automatic", async () => {
    answer(present({ mode: "1-game", kind: "game", held: false, queued: 1, blocking: "memory" }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe("Referee: Gaming · 1 queued");
    expect(warns(screen)).toBe(true);
    expect(noteText(screen)).toEqual([
      "A gate is queued, next in line. It starts when agents have memory to spare.",
    ]);
    expect(screen.container.textContent).not.toContain("dp referee mode set auto");
    expect(copyButton(screen)).toBeNull();
  });

  it("shows the queued count rather than the running count", async () => {
    answer(present({ running: 2, queued: 3 }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe("Referee: Full machine · 3 queued");
  });

  it.each([
    ["gate", 2, "A gate is queued behind 1 job."],
    ["gate", 3, "A gate is queued behind 2 jobs."],
    ["build", 1, "A job is queued, next in line."],
    ["build", 3, "A job is queued behind 2 jobs."],
  ])("places a queued %s at position %i", async (jobKind, position, sentence) => {
    answer(present({ queued: position, position, jobKind, blocking: "gate-turn" }));
    await using screen = await renderLoad();
    expect(noteText(screen)).toEqual([`${sentence} It starts when the gate ahead of it finishes.`]);
  });

  it.each(["reconciling", "cpuset", "thermal", "other"] as const)(
    "waits for admission when blocked by %s",
    async (blocking) => {
      answer(present({ queued: 1, blocking }));
      await using screen = await renderLoad();
      expect(noteText(screen)).toEqual([
        "A gate is queued, next in line. It starts when the referee admits it.",
      ]);
      expect(copyButton(screen)).toBeNull();
    },
  );

  it.each([
    ["1-desk", "desk", "At the desk"],
    ["1-game", "game", "Gaming"],
    ["2", "no-new-jobs", "No new jobs"],
    ["3", "full", "Full machine"],
    ["4", "other", "Mode 4"],
  ] as const)("reads idle mode %s as its label alone", async (mode, kind, label) => {
    answer(present({ mode, kind }));
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe(`Referee: ${label}`);
    expect(warns(screen)).toBe(false);
    expect(noteText(screen)).toEqual([]);
    expect(copyButton(screen)).toBeNull();
  });

  it.each([
    ["mac", "Not on this Mac", "dispatch's referee runs only on Linux."],
    ["unsupported-platform", "Not on this machine", "dispatch's referee runs only on Linux."],
    ["not-running", "Not running", "dp referee status found no referee running on this machine."],
    ["dp-missing", "Not installed", "dp isn't installed on this machine."],
  ] as const)("explains an absent referee: %s", async (reason, value, tooltip) => {
    answer({ status: "absent", reason });
    await using screen = await renderLoad();
    expect(rowText(screen)).toBe(`Referee: ${value}`);
    expect(warns(screen)).toBe(false);
    await page.elementLocator(refereeRow(screen)!).hover();
    await expect.element(page.getByText(tooltip)).toBeVisible();
  });

  it("shows agent memory and the head job's reason in the tooltip", async () => {
    answer(present({ queued: 1 }));
    await using screen = await renderLoad();
    await page.elementLocator(refereeRow(screen)!).hover();
    await expect
      .element(page.getByText("Memory for agents: 3.00 GB free of 16.0 GB"))
      .toBeVisible();
    await expect.element(page.getByText("mode 2 admits no new jobs")).toBeVisible();
    await expect.element(page.getByText("mode 2 admits no new jobs")).toHaveAttribute("lang", "en");
  });

  it("replaces an unreadable status with the next good one in the same row", async () => {
    answer({ status: "unreadable" });
    await using screen = await renderLoad();
    const row = refereeRow(screen);
    expect(rowText(screen)).toBe("Referee: Unavailable");
    expect(warns(screen)).toBe(false);
    await page.elementLocator(row!).hover();
    await expect
      .element(
        page.getByText(
          "RuCode couldn't read the referee's status. It tries again every few seconds.",
        ),
      )
      .toBeVisible();

    answer(present());
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(rowText(screen)).toBe("Referee: Full machine");
    expect(refereeRow(screen)).toBe(row);
  });

  it("updates one row in place as a job queues and clears", async () => {
    answer(present());
    await using screen = await renderLoad();
    const row = refereeRow(screen);

    answer(present({ queued: 1 }));
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(refereeRow(screen)).toBe(row);
    expect(noteText(screen)).toHaveLength(2);

    answer(present());
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(refereeRow(screen)).toBe(row);
    expect(warns(screen)).toBe(false);
    expect(noteText(screen)).toEqual([]);
    expect(copyButton(screen)).toBeNull();
  });

  it.each(["Initial", "Failure"])("leaves the row out while the result is %s", async (tag) => {
    state.referee = { _tag: tag };
    await using screen = await renderLoad();
    expectOtherRows(screen);
    expect(screen.container.textContent).not.toContain("Referee");
    expect(noteText(screen)).toEqual([]);

    answer(present());
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(rowText(screen)).toBe("Referee: Full machine");
  });

  it("keeps the status held across a reconnect hidden until a fresh one arrives", async () => {
    answer(present({ queued: 1 }));
    await using screen = await renderLoad();

    state.phase = "backoff";
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(screen.container.textContent).toBe("");

    state.phase = "connected";
    state.sample = { ...withDisk };
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expectOtherRows(screen);
    expect(refereeRow(screen)).toBeNull();
    expect(noteText(screen)).toEqual([]);

    answer(present());
    await screen.rerender(<ThreadDetailsMachineLoad environmentId={environmentId} />);
    expect(rowText(screen)).toBe("Referee: Full machine");
  });
});
