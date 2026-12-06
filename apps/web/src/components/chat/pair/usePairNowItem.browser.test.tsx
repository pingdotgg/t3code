import "~/index.css";

import {
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairAttention,
  type DispatchPairSeat,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { clickWithFakeTimers, fakeTimers, render } from "../../../../test/render";
import { PairMenu } from "./PairMenu";
import { usePairNowItem } from "./usePairNowItem";

const environmentId = EnvironmentId.make("devbox-env");
const planner = ThreadId.make("planner-chat");
const driverThread = ThreadId.make("thread:dp-pair:notes-ux:driver");
const supervisorThread = ThreadId.make("thread:dp-pair:notes-ux:supervisor");

/** A wall-clock time today, as an ISO string; the line shows it back as local HH:mm. */
const localTime = (hours: number, minutes: number) =>
  new Date(2026, 11, 4, hours, minutes).toISOString();
const NOW = new Date(2026, 11, 4, 16, 0);

const state = vi.hoisted(() => ({
  permissionAtoms: Object.fromEntries(
    ["setSupervision", "checkIn", "stop", "settle", "raiseCeiling", "answerDecision"].map(
      (label) => [label, Symbol(label)],
    ),
  ) as Record<string, symbol>,
  denied: new Set<string>(),
  found: null as unknown,
  shells: new Map<string, unknown>(),
  commands: {} as Record<string, (input: unknown) => Promise<unknown>>,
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
    usePairForThread: () => state.found,
  };
});
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { label: string }) =>
    (input: unknown): Promise<unknown> =>
      state.commands[command.label]!(input),
}));
vi.mock("../../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/entities")>()),
  useThreadShell: (ref: { threadId: string } | null) =>
    ref === null ? null : (state.shells.get(ref.threadId) ?? null),
}));
vi.mock("../../../hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      const command = Object.keys(state.permissionAtoms).find(
        (label) => state.permissionAtoms[label] === atom,
      );
      return command === undefined
        ? (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select)
        : !state.denied.has(command);
    },
  };
});

function seat(role: DispatchPairSeat["role"], overrides: Partial<DispatchPairSeat> = {}) {
  return {
    role,
    threadId: role === "driver" ? driverThread : supervisorThread,
    model: role === "driver" ? "Sonnet 5.5" : "Opus 5.5",
    status: "active",
    since: localTime(13, 0),
    step: "",
    spendUsd: 0,
    ...overrides,
  } satisfies DispatchPairSeat;
}

function attention(
  kind: DispatchPairAttention["kind"],
  overrides: Partial<DispatchPairAttention> = {},
): DispatchPairAttention {
  return { kind, part: "", detail: "", since: null, waitingOnPerson: false, ...overrides };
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
    startedAt: localTime(13, 0),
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
    updatedAt: localTime(15, 59),
    ...rest,
  };
}

function Host() {
  const item = usePairNowItem(environmentId, planner);
  if (item === null) return <p data-empty="" />;
  return (
    <div data-now={item.id} data-needs-person={item.needsPerson === true}>
      <span data-title="">{item.title}</span>
      <span data-description="">{item.description}</span>
      <span data-actions="">{item.actions}</span>
    </div>
  );
}

let calls: Array<{ readonly command: string; readonly input: unknown }> = [];

function resetState() {
  state.found = null;
  state.denied.clear();
  state.shells = new Map();
  calls = [];
  state.commands = Object.fromEntries(
    ["setSupervision", "checkIn", "stop", "settle", "raiseCeiling", "answerDecision"].map(
      (label) => [
        label,
        (input: unknown) => {
          calls.push({ command: label, input });
          return Promise.resolve(AsyncResult.success({ ok: true, coalesced: false }));
        },
      ],
    ),
  );
  state.navigate = () => {};
}

async function renderLine(value: DispatchPair, role: "planner" | "driver" = "planner") {
  state.found = { pair: value, role };
  return await render(<Host />);
}

type Rendered = Awaited<ReturnType<typeof renderLine>>;

const text = (screen: Rendered, slot: "title" | "description" | "actions") =>
  screen.container.querySelector(`[data-${slot}]`)?.textContent;
const titleTone = (screen: Rendered) =>
  screen.container.querySelector("[data-title] > span")?.className ?? "";

describe("usePairNowItem", () => {
  it("is empty on a seat thread", async () => {
    resetState();
    await using seatScreen = await renderLine(
      pair({ attention: [attention("gate-failing", { part: "notes-ux-attach" })] }),
      "driver",
    );
    expect(seatScreen.container.querySelector("[data-empty]")).not.toBeNull();
  });

  it("is empty on a calm running pair", async () => {
    resetState();
    await using screen = await renderLine(pair());
    expect(screen.container.querySelector("[data-empty]")).not.toBeNull();
  });

  it("names the part the driver is stuck on and checks in (scene B1)", async () => {
    resetState();
    await using screen = await renderLine(
      pair({
        attention: [
          attention("gate-failing", {
            part: "notes-ux-attach",
            detail: "The gate failed 3 times on attach.e2e.ts, same assertion each time.",
          }),
        ],
      }),
    );
    expect(text(screen, "title")).toBe("Driver stuck on notes-ux-attach");
    expect(titleTone(screen)).toContain("text-warning-foreground");
    expect(text(screen, "description")).toBe(
      "The gate failed 3 times on attach.e2e.ts, same assertion each time.",
    );
    await page.getByRole("button", { name: "Check in now" }).click();
    expect(calls).toEqual([
      { command: "checkIn", input: { environmentId, input: { slug: "notes-ux" } } },
    ]);
  });

  it("says how long the supervisor has been silent and checks in (scene B2)", async () => {
    resetState();
    using _timers = fakeTimers();
    vi.setSystemTime(NOW);
    await using screen = await renderLine(
      pair({
        supervision: { lastCheckinAt: localTime(14, 48) },
        attention: [attention("missed-checkin", { since: localTime(15, 18) })],
      }),
    );
    expect(text(screen, "title")).toBe("Supervisor hasn't checked in for 1h 12m");
    expect(titleTone(screen)).toContain("text-warning-foreground");
    expect(text(screen, "description")).toBe("The driver is still working unsupervised.");
    await clickWithFakeTimers(page.getByRole("button", { name: "Check in now" }));
    expect(calls).toEqual([
      { command: "checkIn", input: { environmentId, input: { slug: "notes-ux" } } },
    ]);
  });

  it("warns near the ceiling and offers to raise it (scene B3)", async () => {
    resetState();
    await using screen = await renderLine(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    );
    expect(text(screen, "title")).toBe("91% of the $600 ceiling spent");
    expect(titleTone(screen)).toContain("text-warning-foreground");
    expect(text(screen, "description")).toBe("Dispatch pauses the pair at $600.");
    expect(text(screen, "actions")).toBe("Raise ceiling");
  });

  it("says when the pair paused at the ceiling (scene B4)", async () => {
    resetState();
    await using screen = await renderLine(
      pair({
        progress: { partsMerged: 6, partsRunning: 0 },
        spend: { totalUsd: 600, fraction: 1, atCeiling: true },
        attention: [attention("at-ceiling", { since: localTime(15, 58), waitingOnPerson: true })],
      }),
    );
    expect(text(screen, "title")).toBe("Paused at the $600 ceiling since 15:58");
    expect(text(screen, "description")).toBe("1 part left.");
    expect(text(screen, "actions")).toBe("Raise ceiling");
  });

  it("explains a restart while dispatch reconciles, with no action, then that it continued (scene B5)", async () => {
    resetState();
    await using screen = await renderLine(
      pair({
        lifecycle: "reconciling",
        restart: { seenAt: localTime(15, 31), reconciledAt: null },
        attention: [attention("server-restarted", { since: localTime(15, 31) })],
      }),
    );
    expect(text(screen, "title")).toBe("RuCode restarted at 15:31");
    expect(text(screen, "description")).toBe(
      "Dispatch is checking which parts finished before the driver continues.",
    );
    expect(text(screen, "actions")).toBe("");

    state.found = {
      pair: pair({ restart: { seenAt: localTime(15, 31), reconciledAt: localTime(15, 34) } }),
      role: "planner",
    };
    await screen.rerender(<Host />);
    expect(text(screen, "title")).toBe("Continued at 15:34 after the restart");
    expect(text(screen, "actions")).toBe("");
  });

  it("shows the driver's error and opens the driver in the main view (scene B6)", async () => {
    resetState();
    const navigate = vi.fn();
    state.navigate = navigate;
    state.shells.set(driverThread, {
      runtime: {
        status: "failed",
        lastError: "git push was rejected: notes-ux-edit is protected on origin.",
      },
      latestRun: null,
      modelSelection: { instanceId: "claude" },
    });
    await using screen = await renderLine(pair());
    expect(text(screen, "title")).toBe("Driver stopped with an error");
    expect(titleTone(screen)).toContain("text-error-foreground");
    expect(text(screen, "description")).toBe(
      "git push was rejected: notes-ux-edit is protected on origin.",
    );
    await page.getByRole("button", { name: "Message driver" }).click();
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: driverThread },
    });
  });

  it("resumes paused supervision, in a muted line", async () => {
    resetState();
    await using screen = await renderLine(pair({ supervision: { paused: true } }));
    expect(text(screen, "title")).toBe("Supervision paused");
    expect(screen.container.querySelector("[data-title] .text-warning-foreground")).toBeNull();
    expect(text(screen, "description")).toBe(
      "The driver keeps working; no check-ins until you resume.",
    );
    await page.getByRole("button", { name: "Resume supervision" }).click();
    expect(calls).toEqual([
      {
        command: "setSupervision",
        input: { environmentId, input: { slug: "notes-ux", paused: false } },
      },
    ]);
  });

  it("settles a stopped pair, in a muted line", async () => {
    resetState();
    await using screen = await renderLine(
      pair({ lifecycle: "stopped", closedAt: localTime(15, 12) }),
    );
    expect(text(screen, "title")).toBe("Pair stopped at 15:12");
    expect(screen.container.querySelector("[data-title] .text-warning-foreground")).toBeNull();
    await page.getByRole("button", { name: "Settle pair" }).click();
    expect(calls).toEqual([
      { command: "settle", input: { environmentId, input: { slug: "notes-ux" } } },
    ]);
  });

  it("offers a decision's options, recommended first, and answers it (scene 4)", async () => {
    resetState();
    await using screen = await renderLine(
      pair({
        decisions: [
          {
            id: "d7",
            question: "Keep the old notes table?",
            options: [
              { key: "keep", label: "Keep it" },
              { key: "drop", label: "Drop it" },
              { key: "later", label: "Decide later" },
            ],
            needsPerson: true,
            recommended: "drop",
            raisedAt: localTime(15, 50),
          },
        ],
      }),
    );
    expect(text(screen, "title")).toBe("Keep the old notes table?");
    expect(
      Array.from(
        screen.container.querySelectorAll("[data-actions] button"),
        (button) => button.textContent,
      ),
    ).toEqual(["Drop it", "Keep it", "Decide later"]);
    await page.getByRole("button", { name: "Keep it" }).click();
    expect(calls).toEqual([
      {
        command: "answerDecision",
        input: {
          environmentId,
          input: { slug: "notes-ux", decisionId: "d7", optionKey: "keep" },
        },
      },
    ]);
  });

  it.each([
    [
      "degraded",
      pair({ lifecycle: "degraded", stateReason: "dp can't read the referee." }),
      "Dispatch reports a problem with this pair",
      "dp can't read the referee.",
    ],
    [
      "needing the person",
      pair({
        attention: [
          attention("needs-person", {
            part: "notes-ux-edit",
            detail: "The supervisor wants a call on the schema.",
            waitingOnPerson: true,
          }),
        ],
      }),
      "The supervisor needs you",
      "The supervisor wants a call on the schema.",
    ],
  ])("passes on dp's detail when %s and opens the supervisor", async (_, value, title, detail) => {
    resetState();
    const navigate = vi.fn();
    state.navigate = navigate;
    await using screen = await renderLine(value);
    expect(text(screen, "title")).toBe(title);
    expect(text(screen, "description")).toBe(detail);
    await page.getByRole("button", { name: "Open supervisor" }).click();
    expect(navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: supervisorThread },
    });
  });
});

describe("usePairNowItem on a connection that may not change dispatch", () => {
  const decisionPair = () =>
    pair({
      decisions: [
        {
          id: "d7",
          question: "Keep the old notes table?",
          options: [
            { key: "keep", label: "Keep it" },
            { key: "drop", label: "Drop it" },
          ],
          needsPerson: true,
          recommended: "drop",
          raisedAt: localTime(15, 50),
        },
      ],
    });

  it.each([
    [
      "Check in now",
      "checkIn",
      pair({ attention: [attention("gate-failing", { part: "notes-ux-attach" })] }),
    ],
    ["Resume supervision", "setSupervision", pair({ supervision: { paused: true } })],
    ["Settle pair", "settle", pair({ lifecycle: "stopped", closedAt: localTime(15, 12) })],
    [
      "Raise ceiling",
      "raiseCeiling",
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    ],
    ["Keep it", "answerDecision", decisionPair()],
    ["Drop it", "answerDecision", decisionPair()],
  ] as const)(
    "disables %s without the %s permission and enables it with every other",
    async (name, command, value) => {
      resetState();
      const button = () => page.getByRole("button", { name });
      state.denied = new Set(
        Object.keys(state.permissionAtoms).filter((label) => label !== command),
      );
      await using allowedScreen = await renderLine(value);
      await expect.element(button()).toBeEnabled();
      await allowedScreen.unmount();

      state.denied = new Set([command]);
      await using _deniedScreen = await renderLine(value);
      await expect.element(button()).toBeDisabled();
    },
  );

  it("disables every decision option without the permission to answer", async () => {
    resetState();
    state.denied.add("answerDecision");
    await using screen = await renderLine(decisionPair());
    const buttons = Array.from(
      screen.container.querySelectorAll<HTMLButtonElement>("[data-actions] button"),
    );
    expect(buttons.map((button) => button.textContent)).toEqual(["Drop it", "Keep it"]);
    expect(buttons.every((button) => button.disabled)).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("usePairNowItem needing the person", () => {
  const openDecision = {
    id: "d7",
    question: "Keep the old notes table?",
    options: [{ key: "keep", label: "Keep it" }],
    needsPerson: true,
    recommended: "keep",
    raisedAt: localTime(15, 50),
  };
  const needsPerson = (screen: Rendered) =>
    screen.container.querySelector("[data-now]")?.getAttribute("data-needs-person");

  it.each([
    ["at the ceiling", pair({ spend: { totalUsd: 640, fraction: 1.07, atCeiling: true } })],
    ["driver-failed", pair({ seats: [seat("driver", { status: "failed" }), seat("supervisor")] })],
    ["a decision", pair({ decisions: [openDecision] })],
    ["the supervisor needing the person", pair({ attention: [attention("needs-person")] })],
    ["degraded", pair({ lifecycle: "degraded", stateReason: "dp can't read the referee." })],
  ])("flags the line for %s", async (_, value) => {
    resetState();
    await using screen = await renderLine(value);
    expect(needsPerson(screen)).toBe("true");
  });

  it.each([
    ["a failing gate", pair({ attention: [attention("gate-failing", { part: "attach" })] })],
    ["a missed check-in", pair({ attention: [attention("missed-checkin")] })],
    ["nearing the ceiling", pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } })],
    ["paused supervision", pair({ supervision: { paused: true } })],
    ["a stopped pair", pair({ lifecycle: "stopped", closedAt: localTime(15, 12) })],
  ])("leaves the line unflagged for %s", async (_, value) => {
    resetState();
    await using screen = await renderLine(value);
    expect(needsPerson(screen)).toBe("false");
  });
});

describe("RaiseCeilingDialog", () => {
  const raiseCalls = () => calls.filter((call) => call.command === "raiseCeiling");

  async function openDialog(value: DispatchPair) {
    await page.viewport(1280, 800);
    const screen = await renderLine(value);
    await page.getByRole("button", { name: "Raise ceiling" }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    return screen;
  }

  const input = () => page.getByLabelText("New ceiling in dollars");
  const submit = () => page.getByRole("dialog").getByRole("button", { name: "Raise ceiling" });

  it("prefills half again above the ceiling and raises it to that value", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    );
    await expect.element(input()).toHaveValue(900);
    await submit().click();
    await vi.waitFor(() =>
      expect(raiseCalls()).toEqual([
        {
          command: "raiseCeiling",
          input: { environmentId, input: { slug: "notes-ux", usd: 900 } },
        },
      ]),
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("rounds the suggestion up to the next $50", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({ spend: { totalUsd: 230, ceilingUsd: 250, fraction: 0.92, nearCeiling: true } }),
    );
    await expect.element(input()).toHaveValue(400);
  });

  it.each([
    [600, false],
    [599, false],
    [620, false],
    [640, false],
    [641, true],
  ])(
    "with $640 spent of a $600 ceiling, %i dollars enables the button: %s",
    async (usd, enabled) => {
      resetState();
      await using _screen = await openDialog(
        pair({
          spend: { totalUsd: 640, ceilingUsd: 600, fraction: 1.07, atCeiling: true },
          attention: [attention("at-ceiling", { since: localTime(15, 58) })],
        }),
      );
      await input().fill(String(usd));
      expect((submit().element() as HTMLButtonElement).disabled).toBe(!enabled);
    },
  );

  it("raises to a value that is not a multiple of the $50 suggestion step", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    );
    await input().fill("625.5");
    await submit().click();
    await vi.waitFor(() =>
      expect(raiseCalls()).toEqual([
        {
          command: "raiseCeiling",
          input: { environmentId, input: { slug: "notes-ux", usd: 625.5 } },
        },
      ]),
    );
  });

  it("keeps the button disabled while the value is empty", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    );
    await input().fill("");
    await expect.element(submit()).toBeDisabled();
    expect(raiseCalls()).toEqual([]);
  });

  it("says why the button is disabled and ties the reason to the field", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({
        spend: { totalUsd: 640.5, ceilingUsd: 600, fraction: 1.07, atCeiling: true },
        attention: [attention("at-ceiling", { since: localTime(15, 58) })],
      }),
    );
    await input().fill("620");
    await expect.element(submit()).toBeDisabled();
    await expect.element(input()).toHaveAttribute("aria-invalid", "true");
    const reason = page.getByText("Must be more than $640.5");
    await expect.element(reason).toBeVisible();
    await expect
      .element(input())
      .toHaveAttribute("aria-describedby", reason.element().getAttribute("id")!);

    await input().fill("700");
    await expect.element(submit()).toBeEnabled();
    await expect.element(input()).toHaveAttribute("aria-invalid", "false");
    await expect.element(input()).not.toHaveAttribute("aria-describedby");
    expect(page.getByText("Must be more than $640.5").elements()).toEqual([]);
  });

  it("uses the decimal keyboard, since a ceiling can have cents", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({ spend: { totalUsd: 546, fraction: 0.91, nearCeiling: true } }),
    );
    await expect.element(input()).toHaveAttribute("inputmode", "decimal");
  });

  it("moves focus to the card's menu button once the ceiling is raised", async () => {
    resetState();
    await page.viewport(1280, 800);
    const raisedPair = pair({
      spend: { totalUsd: 640, ceilingUsd: 600, fraction: 1.07, atCeiling: true },
      attention: [attention("at-ceiling", { since: localTime(15, 58) })],
    });
    state.found = { pair: raisedPair, role: "planner" };
    state.commands.raiseCeiling = (commandInput) => {
      calls.push({ command: "raiseCeiling", input: commandInput });
      state.found = {
        pair: pair({ spend: { totalUsd: 640, ceilingUsd: 900, fraction: 0.71 } }),
        role: "planner",
      };
      return Promise.resolve(AsyncResult.success({ ok: true, coalesced: false }));
    };
    await using screen = await render(
      <>
        <Host />
        <PairMenu environmentId={environmentId} pair={raisedPair} />
      </>,
    );
    await page.getByRole("button", { name: "Raise ceiling" }).click();
    await submit().click();
    await vi.waitFor(() => expect(raiseCalls()).toHaveLength(1));
    await screen.rerender(
      <>
        <Host />
        <PairMenu environmentId={environmentId} pair={raisedPair} />
      </>,
    );

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(screen.container.querySelector("[data-empty]")).not.toBeNull();
    await expect.element(page.getByRole("button", { name: "notes-ux pair actions" })).toHaveFocus();
  });

  it("returns focus to the Raise ceiling button when the dialog is cancelled", async () => {
    resetState();
    await using _screen = await openDialog(
      pair({
        spend: { totalUsd: 640, ceilingUsd: 600, fraction: 1.07, atCeiling: true },
        attention: [attention("at-ceiling", { since: localTime(15, 58) })],
      }),
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Raise ceiling" })).toHaveFocus();
  });
});
