import "~/index.css";

import {
  DispatchPairError,
  EnvironmentId,
  ThreadId,
  type BootServiceStatus,
  type DispatchPair,
  type DispatchPairSnapshot,
  type RefereeStatus,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import type { BootServiceView } from "../../settings/bootService/bootServiceState.logic";
import { PairStartCard } from "./PairStartCard";

type Fake = {
  readonly fake: "pairs" | "referee" | "permission";
  readonly environmentId: string;
  readonly command?: string;
};
/** Every fake failure is a tagged error, as every RPC failure is. */
type Answer = (input: unknown) => Effect.Effect<unknown, { readonly _tag: string }>;

const state = vi.hoisted(() => ({
  environments: [] as Array<unknown>,
  machines: new Map<string, string>(),
  boot: new Map<string, unknown>(),
  referee: new Map<string, unknown>(),
  pairs: new Map<string, unknown>(),
  canMove: true,
  denied: new Set<string>(),
  options: null as unknown,
  calls: [] as Array<readonly [string, unknown]>,
  answers: {} as Record<string, Answer>,
  shells: new Map<string, unknown>(),
  navigate: (() => {}) as (options: unknown) => void,
  toast: (() => {}) as (toast: unknown) => void,
}));

const fakeCommand = vi.hoisted(() => (name: string) => ({
  label: name,
  permissionAtom: (environmentId: string) => ({ fake: "permission", command: name, environmentId }),
  run: (_registry: unknown, target: unknown) => {
    state.calls.push([name, target]);
    const answer = state.answers[name];
    return answer ? answer(target) : Effect.void;
  },
}));

vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online",
    environments: [...state.environments],
    presentationById: new Map(),
  })) as never,
  useEnvironmentMachines: (() => state.machines) as never,
}));
vi.mock(import("../../settings/bootService/bootServiceState"), async (original) => ({
  ...(await original()),
  useBootServiceView: ((environmentId: string) =>
    state.boot.get(environmentId) ?? { kind: "loading" }) as never,
}));
vi.mock(import("../../../rpc/referee"), () => ({
  refereeStatusAtomFamily: (({ environmentId }: { environmentId: string }) => ({
    fake: "referee",
    environmentId,
  })) as never,
}));
vi.mock(import("./pairState"), async (original) => ({
  ...(await original()),
  dispatchPairAtoms: {
    snapshot: ({ environmentId }: { environmentId: string }) => ({ fake: "pairs", environmentId }),
    authorize: fakeCommand("authorize"),
    setNotNow: fakeCommand("setNotNow"),
    packInitiative: fakeCommand("pack"),
    unpackInitiative: fakeCommand("unpack"),
    decline: fakeCommand("decline"),
    start: fakeCommand("start"),
    releaseInitiative: fakeCommand("release"),
  } as never,
}));
vi.mock(import("../../../state/threadHandoff"), async (original) => ({
  ...(await original()),
  canMoveThreadsAtom: (() => ({ fake: "can-move" })) as never,
  threadHandoffEnvironment: {
    options: () => ({ fake: "options" }),
    start: fakeCommand("handoff"),
    adopt: fakeCommand("adopt"),
  } as never,
}));
vi.mock(import("../../../state/threads"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: { environmentId: string; threadId: string }) =>
        Atom.make(state.shells.get(`${ref.environmentId}:${ref.threadId}`) ?? null)) as never,
    },
  };
});
vi.mock(import("../../ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: ((toast: unknown) => state.toast(toast)) as never,
    },
  };
});
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("@effect/atom-react"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomValue: ((atom: unknown, select?: (value: unknown) => unknown) => {
      const fake = atom as Partial<Fake> & { readonly fake?: string };
      if (fake.fake === "pairs") return state.pairs.get(fake.environmentId!) ?? initial();
      if (fake.fake === "referee") return state.referee.get(fake.environmentId!) ?? initial();
      if (fake.fake === "permission") {
        return !state.denied.has(`${fake.command}:${fake.environmentId}`);
      }
      if (fake.fake === "can-move") return state.canMove;
      if (fake.fake === "options") return state.options;
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    }) as never,
  };
});

function initial() {
  return AsyncResult.initial(true);
}

const mac = EnvironmentId.make("macbook-pro");
const devbox = EnvironmentId.make("devbox");
const devboxWork = EnvironmentId.make("devbox-work");
const air = EnvironmentId.make("macbook-air");
const planner = ThreadId.make("planner-chat");
const movedPlanner = ThreadId.make("planner-chat-on-devbox");

const readyBoot = (status: BootServiceStatus): BootServiceView => ({ kind: "ready", status });
const fullMachine: RefereeStatus = {
  status: "present",
  mode: { name: "3", kind: "full", held: false, reason: "auto", admitJobs: true },
  memory: { budgetBytes: 1, freeBytes: 1 },
  runningCount: 0,
  runningGateCount: 0,
  running: [],
  queuedCount: 0,
  queue: [],
};
const snapshot = (status: DispatchPairSnapshot["status"]): DispatchPairSnapshot => ({
  status,
  detail: "",
  pairs: [],
});
const option = (
  environmentId: EnvironmentId,
  overrides: Partial<ThreadHandoffOption> = {},
): ThreadHandoffOption => ({
  environmentId,
  label: "devbox",
  projectId: null,
  reason: null,
  ...overrides,
});

function machine(input: {
  readonly id: EnvironmentId;
  readonly label: string;
  readonly kind: string;
  readonly os: string;
  readonly connected?: boolean;
  readonly ssh?: { readonly hostname: string; readonly username: string };
}) {
  state.machines.set(input.id, input.kind);
  return {
    environmentId: input.id,
    label: input.label,
    entry: {
      profile:
        input.ssh === undefined
          ? Option.none()
          : Option.some({
              _tag: "SshConnectionProfile",
              target: { alias: input.ssh.hostname, port: null, ...input.ssh },
            }),
    },
    connection: { phase: input.connected === false ? "disconnected" : "connected" },
    serverConfig: { environment: { platform: { os: input.os } } },
  };
}

const pair: DispatchPair = {
  initiative: "notes-ux",
  title: "Notes UX",
  environmentId: mac,
  parentThreadId: planner,
  dir: "/Users/sam/notes",
  generation: 3,
  lifecycle: "proposed",
  stateReason: "",
  startedAt: null,
  closedAt: null,
  start: {
    ceilingUsd: 600,
    driverModel: "sonnet",
    supervisorModel: "opus",
    permissionMode: "auto",
    dir: "/Users/sam/notes",
    statusPath: "status.md",
    donePath: "done.md",
    handoffPath: "handoff.md",
  },
  progress: { wave: 0, wavesTotal: 4, partsMerged: 0, partsTotal: 7, partsRunning: 0 },
  spend: {
    totalUsd: 0,
    ceilingUsd: 600,
    fraction: 0,
    nearCeiling: false,
    atCeiling: false,
    costState: "final",
    wavesUsd: 0,
    bySeat: { driver: 0, supervisor: 0 },
  },
  supervision: {
    paused: false,
    lastCheckinAt: null,
    lastWakeAt: null,
    nextDigestAt: null,
    wakePending: false,
  },
  restart: { seenAt: null, reconciledAt: null },
  seats: [],
  attention: [],
  decisions: [],
  notes: [],
  pendingIntents: 0,
  notNow: false,
  updatedAt: "2026-12-04T09:00:00.000Z",
};

const refused = (message: string) =>
  new DispatchPairError({ reason: "refused", dpCode: "E_REFUSED", dpReason: "", message });

function reset() {
  state.environments = [];
  state.machines.clear();
  state.boot.clear();
  state.referee.clear();
  state.pairs.clear();
  state.shells.clear();
  state.canMove = true;
  state.denied.clear();
  state.options = AsyncResult.initial(true);
  state.calls = [];
  state.answers = {};
  state.navigate = vi.fn();
  state.toast = vi.fn();
}

/** The four machines of the design brief, with the chat on the MacBook Pro. */
function sceneE1() {
  reset();
  state.environments = [
    machine({ id: mac, label: "MacBook Pro", kind: "laptop", os: "darwin" }),
    machine({
      id: devbox,
      label: "devbox",
      kind: "server",
      os: "linux",
      ssh: { hostname: "devbox.tail", username: "sam" },
    }),
    machine({
      id: devboxWork,
      label: "devbox",
      kind: "server",
      os: "linux",
      ssh: { hostname: "devbox.tail", username: "work" },
    }),
    machine({ id: air, label: "MacBook Air", kind: "laptop", os: "darwin", connected: false }),
  ];
  state.boot.set(mac, readyBoot({ _tag: "off", startsAt: "login", turnOnRestartsServer: false }));
  state.boot.set(devbox, readyBoot({ _tag: "on", startsAt: "boot", version: "1.0.0" }));
  state.boot.set(devboxWork, readyBoot({ _tag: "on", startsAt: "boot", version: "1.0.0" }));
  state.boot.set(air, { kind: "unknown", reason: "disconnected" });
  state.referee.set(mac, AsyncResult.success({ status: "absent", reason: "mac" }));
  state.referee.set(devbox, AsyncResult.success(fullMachine));
  state.referee.set(devboxWork, AsyncResult.success(fullMachine));
  for (const id of [mac, devbox, devboxWork]) {
    state.pairs.set(id, AsyncResult.success(snapshot("ready")));
  }
  state.options = AsyncResult.success({ options: [option(devbox), option(devboxWork)] });
}

function rows(container: HTMLElement) {
  return [...container.querySelectorAll("[data-machine-row]")].map((row) => {
    const radio = row.querySelector('[role="radio"]')!;
    return {
      text: row.textContent,
      checked: radio.getAttribute("aria-checked") === "true",
      disabled: radio.hasAttribute("data-disabled"),
    };
  });
}

/** Base UI's modal backdrop sits over the popup without the app's stylesheet, so click the node. */
async function confirmMove(dialog: Locator) {
  const button = dialog.getByRole("button", { name: "Move to devbox and start" });
  await expect.element(button).toBeEnabled();
  await act(() => (button.element() as HTMLElement).click());
}

const card = (overrides: Partial<DispatchPair> = {}, environmentId = mac) => (
  <PairStartCard
    environmentId={environmentId}
    plannerThreadId={planner}
    pair={{ ...pair, ...overrides }}
  />
);

describe("PairStartCard", () => {
  it("prefers the devbox that starts at boot over a chat on a Mac (scene E1)", async () => {
    sceneE1();
    await using screen = await render(card());

    expect(screen.container.textContent).toContain("notes-ux");
    expect(screen.container.textContent).toContain("Ready to start · 7 parts in 4 waves");
    expect(screen.container.textContent).toContain("$600 ceiling");
    expect(screen.container.textContent).toContain("Sonnet driver · Opus supervisor");
    expect(rows(screen.container)).toEqual([
      {
        text: "MacBook ProThis chat's machine · Stops when this Mac sleeps",
        checked: false,
        disabled: false,
      },
      {
        text: "devboxAccount sam · Starts at boot · Referee: Full machine",
        checked: true,
        disabled: false,
      },
      {
        text: "devboxAccount work · Starts at boot · Referee: Full machine",
        checked: false,
        disabled: false,
      },
      { text: "MacBook AirNot connected", checked: false, disabled: true },
    ]);
    await expect
      .element(screen.getByRole("button", { name: "Move to devbox and start…" }))
      .toBeEnabled();
    expect(screen.container.textContent).toContain(
      "This chat moves to devbox first, so the planner and the pair share it.",
    );
  });

  it("starts the pair here with authorize when the chat's own machine is picked", async () => {
    sceneE1();
    await using screen = await render(card());

    await screen.getByText("MacBook Pro").click({ force: true });
    expect(screen.container.textContent).toContain("The pair starts here, next to this chat.");
    await screen.getByRole("button", { name: "Start pair" }).click();

    expect(state.calls).toEqual([
      ["authorize", { environmentId: mac, input: { slug: "notes-ux" } }],
    ]);
  });

  it("shows dp's message when authorize is refused", async () => {
    sceneE1();
    state.answers.authorize = () => Effect.fail(refused("dp needs the operator grant."));
    await using screen = await render(card());

    await screen.getByText("MacBook Pro").click({ force: true });
    await screen.getByRole("button", { name: "Start pair" }).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("dp needs the operator grant.");
  });

  it("says RuCode couldn't confirm an authorize whose reply was lost, until the next snapshot", async () => {
    sceneE1();
    state.answers.authorize = () =>
      Effect.fail({ _tag: "EnvironmentRpcUnavailableError", message: "Connection lost." });
    await using screen = await render(card());

    await screen.getByText("MacBook Pro").click({ force: true });
    await screen.getByRole("button", { name: "Start pair" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("RuCode couldn't confirm whether the pair started.");

    await screen.rerender(card({ updatedAt: "2026-12-04T09:05:00.000Z" }));
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(screen.container.textContent).toContain("Ready to start");
  });

  it("folds on Not now and unfolds on Start… (scene E1b)", async () => {
    sceneE1();
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Not now" }).click();
    expect(state.calls).toEqual([
      [
        "setNotNow",
        { environmentId: mac, input: { slug: "notes-ux", generation: 3, notNow: true } },
      ],
    ]);
    await expect.element(screen.getByText("notes-ux · Not started")).toBeVisible();
    expect(screen.container.querySelector("[data-machine-row]")).toBeNull();

    await screen.rerender(card({ notNow: true, updatedAt: "2026-12-04T09:01:00.000Z" }));
    await screen.getByRole("button", { name: "Start the notes-ux pair" }).click();
    expect(state.calls.at(-1)).toEqual([
      "setNotNow",
      { environmentId: mac, input: { slug: "notes-ux", generation: 3, notNow: false } },
    ]);
    await expect.element(screen.getByText("Ready to start · 7 parts in 4 waves")).toBeVisible();
  });

  it("keeps the folded card's text at full opacity and gives Start… a finger-sized target", async () => {
    sceneE1();
    await using screen = await render(card({ notNow: true }));

    const label = screen.getByText("notes-ux · Not started").element();
    for (let element: Element | null = label; element !== null; element = element.parentElement) {
      expect(getComputedStyle(element).opacity).toBe("1");
      if (element === screen.container) break;
    }
    expect(
      screen.getByRole("button", { name: "Start the notes-ux pair" }).element().className,
    ).toContain("pointer-coarse:min-h-11");
  });

  it("names the other account on the same host (scene E3)", async () => {
    sceneE1();
    await using screen = await render(card({}, devbox));

    expect(rows(screen.container)[1]).toEqual({
      text: "devboxThis chat's machine · Account sam · Starts at boot · Referee: Full machine",
      checked: true,
      disabled: false,
    });
    await screen
      .getByText("Account work · Starts at boot · Referee: Full machine")
      .click({ force: true });
    expect(screen.container.textContent).toContain(
      "This chat moves to the work account first, so the planner and the pair share it.",
    );
    await screen.getByRole("button", { name: "Move to the work account and start…" }).click();

    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByRole("heading"))
      .toHaveTextContent("Move to the work account and start the pair?");
    expect(dialog.element().textContent).toContain(
      "From now on this conversation lives in the work account on devbox, with its code, including commits you have not pushed and uncommitted changes. The sam account keeps a read-only copy.",
    );
  });

  it("moves the chat, starts the pair there and opens the moved planner (scene E2)", async () => {
    sceneE1();
    state.answers.pack = () =>
      Effect.succeed({ slug: "notes-ux", packId: "pack-1", archiveBase64: "YQ==", bytes: 1 });
    state.answers.handoff = () =>
      Effect.succeed({
        state: "departed",
        handoffId: "handoff-1",
        environmentId: devbox,
        label: "devbox",
        threadId: movedPlanner,
      });
    state.shells.set(`${devbox}:${movedPlanner}`, {
      worktreePath: "/home/sam/notes",
      projectId: "project-1",
    });
    state.answers.unpack = () => Effect.succeed({ slug: "notes-ux", packId: "pack-1" });
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByRole("heading"))
      .toHaveTextContent("Move to devbox and start the pair?");
    expect(dialog.element().textContent).toContain(
      "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
    );
    expect(dialog.element().textContent).toContain(
      "Once it's there, the notes-ux pair starts on devbox: the planner, Driver and Supervisor all run there.",
    );
    await confirmMove(dialog);

    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledTimes(1));
    expect(state.calls.map(([name]) => name)).toEqual([
      "pack",
      "handoff",
      "unpack",
      "decline",
      "start",
      "authorize",
      "release",
    ]);
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: devbox, threadId: movedPlanner },
    });
  });

  it("keeps the confirm open and undismissable while the move runs", async () => {
    sceneE1();
    state.answers.pack = () => Effect.never;
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    const dialog = page.getByRole("dialog");
    await confirmMove(dialog);

    await expect
      .element(dialog.getByRole("button", { name: /Moving and starting…/ }))
      .toBeDisabled();
    await expect.element(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Close" }).query()).toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).toBeInTheDocument();
  });

  it("disables every machine but the chat's own with dp's message when pack fails", async () => {
    sceneE1();
    state.answers.pack = () => Effect.fail(refused("A part is already past specced."));
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    await confirmMove(page.getByRole("dialog"));

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(state.calls.map(([name]) => name)).toEqual(["pack"]);
    expect(rows(screen.container)).toEqual([
      {
        text: "MacBook ProThis chat's machine · Stops when this Mac sleeps",
        checked: true,
        disabled: false,
      },
      { text: "devboxA part is already past specced.", checked: false, disabled: true },
      { text: "devboxA part is already past specced.", checked: false, disabled: true },
      { text: "MacBook AirNot connected", checked: false, disabled: true },
    ]);
    await expect.element(screen.getByRole("button", { name: "Start pair" })).toBeEnabled();
  });

  it("says the pair started but the copy here wasn't cleaned up when release fails", async () => {
    sceneE1();
    state.answers.pack = () =>
      Effect.succeed({ slug: "notes-ux", packId: "pack-1", archiveBase64: "YQ==", bytes: 1 });
    state.answers.handoff = () =>
      Effect.succeed({
        state: "departed",
        handoffId: "handoff-1",
        environmentId: devbox,
        label: "devbox",
        threadId: movedPlanner,
      });
    state.shells.set(`${devbox}:${movedPlanner}`, {
      worktreePath: "/home/sam/notes",
      projectId: "project-1",
    });
    state.answers.unpack = () => Effect.succeed({ slug: "notes-ux", packId: "pack-1" });
    state.answers.release = () => Effect.fail(refused("The copy is in use."));
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    await confirmMove(page.getByRole("dialog"));

    await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledTimes(1));
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "warning",
        title: "The pair started on devbox, but the copy here wasn't cleaned up.",
      }),
    );
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: devbox, threadId: movedPlanner },
    });
  });

  it("says RuCode couldn't confirm a move whose reply was lost and leaves the card as it was", async () => {
    sceneE1();
    state.answers.pack = () =>
      Effect.fail({ _tag: "EnvironmentRpcUnavailableError", message: "Connection lost." });
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    await confirmMove(page.getByRole("dialog"));

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("RuCode couldn't confirm whether the move finished.");
    expect(rows(screen.container)[1]!.disabled).toBe(false);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it("says nothing changed when the chat could not move", async () => {
    sceneE1();
    state.answers.pack = () =>
      Effect.succeed({ slug: "notes-ux", packId: "pack-1", archiveBase64: "YQ==", bytes: 1 });
    state.answers.handoff = () =>
      Effect.fail({ _tag: "ThreadHandoffError", message: "devbox refused the move." });
    await using screen = await render(card());

    await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
    await confirmMove(page.getByRole("dialog"));

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Nothing changed; the pair is still ready to start here. devbox refused the move.",
      );
    expect(state.calls.map(([name]) => name)).toEqual(["pack", "handoff"]);
    await expect
      .element(screen.getByRole("button", { name: "Move to devbox and start…" }))
      .toBeEnabled();
  });

  it.each(["unpack", "decline"] as const)(
    "tells the person the chat moved without the pair when %s is refused, and opens the moved chat",
    async (step) => {
      sceneE1();
      state.answers.pack = () =>
        Effect.succeed({ slug: "notes-ux", packId: "pack-1", archiveBase64: "YQ==", bytes: 1 });
      state.answers.handoff = () =>
        Effect.succeed({
          state: "departed",
          handoffId: "handoff-1",
          environmentId: devbox,
          label: "devbox",
          threadId: movedPlanner,
        });
      state.shells.set(`${devbox}:${movedPlanner}`, {
        worktreePath: "/home/sam/notes",
        projectId: "project-1",
      });
      state.answers.unpack = () => Effect.succeed({ slug: "notes-ux", packId: "pack-1" });
      state.answers[step] = () => Effect.fail(refused("dp there isn't bound to an operator."));
      await using screen = await render(card());

      await screen.getByRole("button", { name: "Move to devbox and start…" }).click();
      await confirmMove(page.getByRole("dialog"));

      await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledTimes(1));
      expect(state.navigate).toHaveBeenCalledWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: devbox, threadId: movedPlanner },
      });
      expect(state.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "This chat moved to devbox, but the pair did not come with it.",
          description: "dp there isn't bound to an operator.",
        }),
      );
      expect(JSON.stringify(vi.mocked(state.toast).mock.calls)).not.toContain("Nothing changed");
      expect(screen.container.textContent).not.toContain("Nothing changed");
    },
  );

  it("disables a machine whose dp refuses RuCode or can't be read, with the reason", async () => {
    sceneE1();
    state.pairs.set(devbox, AsyncResult.success(snapshot("operator-unbound")));
    state.pairs.set(devboxWork, AsyncResult.success(snapshot("unreadable")));
    await using screen = await render(card());

    expect(rows(screen.container).map(({ text, disabled }) => [text, disabled])).toEqual([
      ["MacBook ProThis chat's machine · Stops when this Mac sleeps", false],
      ["devboxDispatch on devbox isn't accepting RuCode", true],
      ["devboxCan't read dispatch on devbox", true],
      ["MacBook AirNot connected", true],
    ]);
    await expect.element(screen.getByRole("button", { name: "Start pair" })).toBeEnabled();
  });

  it("gives each reason a machine can't take the pair", async () => {
    sceneE1();
    state.pairs.set(devbox, AsyncResult.success(snapshot("dp-missing")));
    state.pairs.set(devboxWork, AsyncResult.success(snapshot("dp-incompatible")));
    state.environments[3] = machine({
      id: air,
      label: "MacBook Air",
      kind: "laptop",
      os: "darwin",
    });
    state.boot.set(air, { kind: "loading" });
    state.pairs.set(air, AsyncResult.fail(new Error("Unknown method dispatchPair.subscribe")));
    await using screen = await render(card());

    expect(rows(screen.container).map(({ text, disabled }) => [text, disabled])).toEqual([
      ["MacBook ProThis chat's machine · Stops when this Mac sleeps", false],
      ["devboxDispatch isn't installed", true],
      ["devboxNeeds a newer dispatch", true],
      ["MacBook AirUpdate RuCode on MacBook Air", true],
    ]);
    await expect.element(screen.getByRole("button", { name: "Start pair" })).toBeEnabled();
  });

  it("shows why the chat can't move to a machine", async () => {
    sceneE1();
    state.options = AsyncResult.success({
      options: [
        option(devbox, { reason: "devbox runs an older RuCode." }),
        option(devboxWork, { reason: "Pick a project", projectSelectionRequired: true }),
      ],
    });
    await using screen = await render(card());

    expect(rows(screen.container).map(({ text, disabled }) => [text, disabled])).toEqual([
      ["MacBook ProThis chat's machine · Stops when this Mac sleeps", false],
      ["devboxdevbox runs an older RuCode.", true],
      ["devboxOpen this project on devbox first", true],
      ["MacBook AirNot connected", true],
    ]);
  });

  it("links a machine that doesn't start at boot to its switch", async () => {
    sceneE1();
    state.boot.set(
      devbox,
      readyBoot({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false }),
    );
    await using screen = await render(card());

    const link = screen.getByRole("link", { name: "Doesn't start at boot" });
    await expect.element(link).toHaveAttribute("href", "/settings/connections?machine=devbox");
    expect(rows(screen.container)[1]!.text).toBe(
      "devboxAccount sam · Doesn't start at boot · Referee: Full machine",
    );
  });

  it("keeps the settings link out of the machine's label, so it doesn't move the selection", async () => {
    sceneE1();
    state.boot.set(
      devbox,
      readyBoot({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false }),
    );
    await using screen = await render(card());
    const checked = () => rows(screen.container).map((row) => row.checked);
    const initial = checked();
    expect(initial).not.toEqual([true, false, false, false]);

    const link = screen.getByRole("link", { name: "Doesn't start at boot" });
    expect(link.element().closest("label")).toBeNull();
    await link.click();
    expect(checked()).toEqual(initial);

    await screen.getByText("MacBook Pro", { exact: true }).click({ force: true });
    expect(checked()).toEqual([true, false, false, false]);
  });

  it("adds a machine's facts in place as they arrive, keeping it enabled meanwhile", async () => {
    sceneE1();
    state.boot.set(devbox, { kind: "loading" });
    state.referee.delete(devbox);
    state.pairs.delete(devbox);
    await using screen = await render(card());

    expect(rows(screen.container)[1]).toEqual({
      text: "devboxAccount sam",
      checked: false,
      disabled: false,
    });

    state.boot.set(devbox, readyBoot({ _tag: "on", startsAt: "boot", version: "1.0.0" }));
    state.referee.set(devbox, AsyncResult.success(fullMachine));
    state.pairs.set(devbox, AsyncResult.success(snapshot("ready")));
    await screen.rerender(card());

    expect(rows(screen.container)[1]!.text).toBe(
      "devboxAccount sam · Starts at boot · Referee: Full machine",
    );
  });

  describe("without operate permission", () => {
    it("disables Start pair on the chat's own machine and never calls authorize", async () => {
      sceneE1();
      state.denied.add(`authorize:${mac}`);
      await using screen = await render(card());

      await screen.getByText("MacBook Pro").click({ force: true });
      await expect.element(screen.getByRole("button", { name: "Start pair" })).toBeDisabled();
      expect(state.calls).toEqual([]);
    });

    it("disables Not now and, once folded, Start…", async () => {
      sceneE1();
      state.denied.add(`setNotNow:${mac}`);
      await using screen = await render(card());

      await expect.element(screen.getByRole("button", { name: "Not now" })).toBeDisabled();
      await screen.rerender(card({ notNow: true }));
      await expect
        .element(screen.getByRole("button", { name: "Start the notes-ux pair" }))
        .toBeDisabled();
      expect(state.calls).toEqual([]);
    });

    it.each(["pack", "decline", "release"] as const)(
      "disables the move when this connection may not %s here",
      async (command) => {
        sceneE1();
        state.denied.add(`${command}:${mac}`);
        await using screen = await render(card());

        await expect
          .element(screen.getByRole("button", { name: "Move to devbox and start…" }))
          .toBeDisabled();
        expect(page.getByRole("dialog").query()).toBeNull();
        expect(state.calls).toEqual([]);
      },
    );

    it.each(["unpack", "start", "authorize"] as const)(
      "disables a target this connection may not %s on, before the chat could move",
      async (command) => {
        sceneE1();
        state.denied.add(`${command}:${devbox}`);
        await using screen = await render(card());

        expect(rows(screen.container).map(({ text, disabled }) => [text, disabled])).toEqual([
          ["MacBook ProThis chat's machine · Stops when this Mac sleeps", false],
          ["devboxThis connection can't start pairs on devbox", true],
          ["devboxAccount work · Starts at boot · Referee: Full machine", false],
          ["MacBook AirNot connected", true],
        ]);
        await expect
          .element(screen.getByRole("button", { name: "Move to devbox and start…" }))
          .toBeEnabled();
        expect(state.calls).toEqual([]);
      },
    );
  });

  it("lists only the chat's own machine, picked, when it is the only one RuCode knows", async () => {
    reset();
    state.environments = [machine({ id: mac, label: "MacBook Pro", kind: "laptop", os: "darwin" })];
    state.boot.set(mac, readyBoot({ _tag: "off", startsAt: "login", turnOnRestartsServer: false }));
    state.pairs.set(mac, AsyncResult.success(snapshot("ready")));
    await using screen = await render(card());

    expect(rows(screen.container)).toEqual([
      {
        text: "MacBook ProThis chat's machine · Stops when this Mac sleeps",
        checked: true,
        disabled: false,
      },
    ]);
    await expect.element(screen.getByRole("button", { name: "Start pair" })).toBeEnabled();
  });
});
