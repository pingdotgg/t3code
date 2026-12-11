import {
  EnvironmentId,
  ThreadId,
  type DispatchPair,
  type DispatchPairSeat,
  type DispatchPairSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type { Atom } from "effect/reactivity";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: () => ({ openMenu, closeMenu: () => {}, readMenu: () => null }),
}));

<<<<<<< HEAD
const pairSnapshot = vi.hoisted(() => ({
  atom: null as unknown as Atom.Writable<AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>>,
}));
vi.mock(import("@t3tools/client-runtime/state/dispatch-pair"), async (importOriginal) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  pairSnapshot.atom = Atom.make<AsyncResult.AsyncResult<DispatchPairSnapshot, unknown>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    createDispatchPairEnvironmentAtoms: (() => ({ snapshot: () => pairSnapshot.atom })) as never,
  };
});

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
||||||| 163c174803
import { render, stubGlobal } from "../../../test/render";
=======
import { render } from "../../../test/render";
>>>>>>> 48308f146c
import { ChatHeader } from "./ChatHeader";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        parentThreadLink={null}
        onOpenThread={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);
<<<<<<< HEAD

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).toEqual([true]);
});

describe("in a dispatch pair", () => {
  const environmentId = EnvironmentId.make("environment");
  const planner = ThreadId.make("planner-chat");
  const driver = ThreadId.make("thread:dp-pair:notes-ux:driver");
  const supervisor = ThreadId.make("thread:dp-pair:notes-ux:supervisor");
  const plannerTitle = "Plan the notes UX follow-ups";
  const driverTitle = "Driver · notes-ux";

  function seat(role: DispatchPairSeat["role"], status: DispatchPairSeat["status"] = "active") {
    return {
      role,
      threadId: role === "driver" ? driver : supervisor,
      model: "sonnet",
      status,
      since: null,
      step: "",
      spendUsd: 0,
    } satisfies DispatchPairSeat;
  }

  function pair(seats: ReadonlyArray<DispatchPairSeat>): DispatchPair {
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
      seats,
      attention: [],
      decisions: [],
      notes: [],
      pendingIntents: 0,
      notNow: false,
      updatedAt: "2026-12-04T09:30:00.000Z",
    };
  }

  const running = pair([seat("driver"), seat("supervisor")]);

  function publish(
    snapshot:
      | {
          readonly status: DispatchPairSnapshot["status"];
          readonly pairs: ReadonlyArray<DispatchPair>;
        }
      | "loading"
      | "failed",
  ) {
    appAtomRegistry.set(
      pairSnapshot.atom,
      snapshot === "loading"
        ? AsyncResult.initial(true)
        : snapshot === "failed"
          ? AsyncResult.failure(Cause.fail("subscription failed"))
          : AsyncResult.success({ status: snapshot.status, detail: "", pairs: snapshot.pairs }),
    );
  }

  function seatHeader(input: {
    threadId: ThreadId;
    title: string;
    parent: { threadId: ThreadId; title: string } | null;
    onOpenThread?: (threadId: ThreadId) => void;
  }) {
    return (
      <AppAtomRegistryProvider>
        <ChatHeader
          activeThreadEnvironmentId={environmentId}
          activeThreadId={input.threadId}
          activeThreadTitle={input.title}
          isServerThread
          activeProject={null}
          parentThreadLink={input.parent}
          onOpenThread={input.onOpenThread ?? (() => {})}
          rightPanelOpen={false}
          onNewThreadInProject={() => {}}
        />
      </AppAtomRegistryProvider>
    );
  }

  const driverHeader = (onOpenThread?: (threadId: ThreadId) => void) =>
    seatHeader({
      threadId: driver,
      title: driverTitle,
      parent: { threadId: planner, title: plannerTitle },
      ...(onOpenThread ? { onOpenThread } : {}),
    });

  it("shows the planner as the parent crumb and lets the switcher name a driver seat", async () => {
    publish({ status: "ready", pairs: [running] });
    const onOpenThread = vi.fn();
    await using screen = await render(driverHeader(onOpenThread));

    await expect.element(screen.getByRole("group", { name: "Seat" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Driver", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: `Thread actions for ${driverTitle}` }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: driverTitle }).element().className).toContain(
      "sr-only",
    );

    await screen.getByRole("button", { name: `Open parent thread: ${plannerTitle}` }).click();
    await screen.getByRole("button", { name: "Supervisor", exact: true }).click();
    expect(onOpenThread.mock.calls).toEqual([[planner], [supervisor]]);
  });

  it("keeps the planner's own title beside the switcher", async () => {
    publish({ status: "ready", pairs: [running] });
    await using screen = await render(
      seatHeader({ threadId: planner, title: plannerTitle, parent: null }),
    );

    await expect
      .element(screen.getByRole("button", { name: "Plan", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: `Thread actions for ${plannerTitle}` }))
      .toBeVisible();
  });

  it.each(["loading", "failed"] as const)(
    "shows an ordinary header while the pair snapshot is %s, then adds the switcher",
    async (state) => {
      publish(state);
      await using screen = await render(driverHeader());

      await expect
        .element(screen.getByRole("button", { name: `Thread actions for ${driverTitle}` }))
        .toBeVisible();
      expect(
        screen.container.querySelector('[data-slot="toggle-group"], [data-slot="menu-trigger"]'),
      ).toBeNull();

      publish({ status: "ready", pairs: [running] });
      await expect.element(screen.getByRole("group", { name: "Seat" })).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: `Thread actions for ${driverTitle}` }))
        .not.toBeInTheDocument();
    },
  );

  it("shows no switcher for a thread in no pair", async () => {
    publish({ status: "ready", pairs: [running] });
    await using screen = await render(
      seatHeader({ threadId: ThreadId.make("other-chat"), title: "Fix login", parent: null }),
    );

    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Fix login" }))
      .toBeVisible();
    expect(
      screen.container.querySelector('[data-slot="toggle-group"], [data-slot="menu-trigger"]'),
    ).toBeNull();
  });

  it("keeps the last-known switcher while dispatch can't be read and updates it in place", async () => {
    publish({ status: "ready", pairs: [running] });
    await using screen = await render(driverHeader());
    const group = screen.getByRole("group", { name: "Seat" });
    await expect.element(group).toBeVisible();
    const shown = group.element();

    publish({ status: "unreadable", pairs: [running] });
    await expect.element(group).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: `Thread actions for ${driverTitle}` }))
      .not.toBeInTheDocument();

    publish({ status: "ready", pairs: [pair([seat("driver"), seat("supervisor", "failed")])] });
    await expect.element(screen.getByRole("button", { name: "Supervisor · Failed" })).toBeVisible();
    expect(group.element()).toBe(shown);
  });
});
||||||| 163c174803

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).toEqual([true]);
});
=======
>>>>>>> 48308f146c
