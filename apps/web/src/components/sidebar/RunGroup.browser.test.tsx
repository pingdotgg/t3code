import {
  type AuthSessionState,
  EnvironmentId,
  type LocalApi,
  type PluginDispatchReadiness,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRole,
  type PluginRunRoleState,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../hooks/useNowMinute";
import { readLocalApi } from "../../localApi";
import * as liveAtoms from "../../pluginCards/live/liveAtoms";
import type { RunSidebarGroup } from "../../pluginCards/live/runsIndex";
import { runsAtoms } from "../../rpc/runs";
import { type EnvironmentPresentation, useEnvironment } from "../../state/environments";
import { environmentSession } from "../../state/session";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarFoldedGroupRow } from "./SidebarFoldedGroupRow";
import { SidebarInitiativeFolderHeader } from "./SidebarInitiativeFolderHeader";
import { SidebarRunGroup } from "./SidebarRunGroup";

vi.mock("../../hooks/useCopyToClipboard", { spy: true });
vi.mock("../../hooks/useNowMinute", { spy: true });
vi.mock("../../localApi", { spy: true });
vi.mock("../../pluginCards/live/liveAtoms", { spy: true });
vi.mock("../../state/environments", { spy: true });

const at = "2026-11-21T09:00:00.000Z";
const slug = "checkout";
const title = "Checkout revamp";

function readiness(dp: PluginDispatchReadiness["dp"]["status"]): PluginDispatchReadiness {
  return {
    checkedAt: at,
    dp: { status: dp, path: null, version: null, minimumVersion: "1.0.0", detail: null },
    tmux: { available: true, version: null, reason: null },
    claude: { found: true, version: null },
    messaging: { usable: true, reason: null },
    steering: { available: true, reason: null },
  };
}

function role(name: PluginRunRole, ids: ReadonlyArray<string>): PluginRunRoleState {
  const threadIds = ids.map((id) => ThreadId.make(id));
  return {
    role: name,
    threadId: threadIds.at(-1) ?? null,
    threadIds,
    sessionId: null,
    incarnation: threadIds.length,
    incarnations: threadIds.length,
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  };
}

function pair(overrides: Partial<PluginRun> = {}): PluginRun {
  return {
    slug,
    dir: "/repo",
    state: "running",
    stateReason: null,
    stateAt: null,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
    roles: {
      driver: role("driver", ["driver-1", "driver-2"]),
      supervisor: role("supervisor", ["supervisor-1"]),
    },
    messages: [],
    updatedAt: at,
    closedAt: null,
    ...overrides,
  };
}

const initiative: PluginLiveInitiative = {
  slug,
  title,
  closed: false,
  wave: { current: 2, total: 3, partsSettled: 0, partsTotal: 1 },
  settled: { count: 0, total: 1 },
  running: 1,
  openDecisions: 0,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: null,
  asOf: at,
  parts: [],
};

function liveState(run: PluginRun, overrides: Partial<PluginLiveState> = {}): PluginLiveState {
  return {
    asOf: at,
    initiatives: [initiative],
    children: [
      {
        id: "child-beta",
        kind: "run",
        initiative: slug,
        part: "beta",
        wave: 2,
        phase: "gate",
        state: "running",
        threadId: null,
        dir: "/repo",
        startedAt: at,
        updatedAt: at,
        costUsd: null,
      },
    ],
    decisions: [],
    waitingThreadIds: [],
    runs: [run],
    dispatch: readiness("ok"),
    ...overrides,
  };
}

function withoutRuns({ runs: _runs, ...state }: PluginLiveState): PluginLiveState {
  return state;
}

let nextEnvironment = 0;

function setup(
  stack: DisposableStack,
  options: {
    readonly run?: PluginRun;
    /** Null while the environment's live state is loading. */
    readonly live?: PluginLiveState | null;
    readonly initiative?: PluginLiveInitiative | null;
    readonly permission?: boolean;
  } = {},
) {
  // The drop-permission atom is cached per environment, so each test gets a fresh one.
  const environmentId = EnvironmentId.make(`devbox-${nextEnvironment++}`);
  const run = options.run ?? pair();
  const live = options.live === undefined ? liveState(run) : options.live;
  const environmentRuns = {
    status: live === null ? ("loading" as const) : ("ready" as const),
    live,
    runs: live?.runs ?? [],
  };
  stack.use(vi.mocked(useNowMinute).mockReturnValue("2026-11-21T10:00"));
  stack.use(
    vi.mocked(useEnvironment).mockReturnValue({
      environmentId,
      label: "devbox",
      connection: { phase: "connected", error: null, traceId: null },
      entry: { target: { _tag: "PrimaryConnectionTarget" }, profile: Option.none() },
    } as unknown as EnvironmentPresentation),
  );
  stack.use(vi.spyOn(liveAtoms, "useEnvironmentRuns").mockReturnValue(environmentRuns));
  stack.use(vi.spyOn(liveAtoms, "readEnvironmentRuns").mockReturnValue(environmentRuns));
  stack.use(
    vi
      .spyOn(liveAtoms, "useLiveInitiative")
      .mockReturnValue(options.initiative === undefined ? initiative : options.initiative),
  );
  stack.use(
    vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(Atom.make(AsyncResult.success({} as AuthSessionState))),
  );
  stack.use(
    vi
      .spyOn(runsAtoms.dropInitiative, "permissionAtom")
      .mockReturnValue(Atom.make(options.permission ?? true)),
  );
  const show = vi.fn<LocalApi["contextMenu"]["show"]>().mockResolvedValue(null);
  stack.use(
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi),
  );
  const group: RunSidebarGroup = {
    key: `${environmentId}:run:${slug}`,
    environmentId,
    slug,
    label: title,
    run,
    live: live ?? liveState(run),
    driverThreadId: run.roles.driver.threadId,
    supervisorThreadId: run.roles.supervisor.threadId,
    threadIds: [...run.roles.driver.threadIds, ...run.roles.supervisor.threadIds],
  };
  return { environmentId, group, show };
}

const runRow = (screen: Awaited<ReturnType<typeof render>>) =>
  screen.getByTestId("sidebar-run-row");

describe("SidebarRunGroup", () => {
  it("draws one group of exactly Run, Driver and Supervisor rows, linking each role to its current session", async () => {
    using stack = new DisposableStack();
    const { environmentId, group } = setup(stack);
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole="driver"
            folderRow="folder:acme"
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    const groups = screen.getByTestId("sidebar-run-group");
    await expect.element(groups).toBeInTheDocument();
    expect(groups.all()).toHaveLength(1);
    const rows = groups.element().querySelectorAll("[data-sidebar-row]");
    expect([...rows].map((row) => row.getAttribute("data-testid"))).toEqual([
      "sidebar-run-row",
      "sidebar-run-driver-row",
      "sidebar-run-supervisor-row",
    ]);

    const driver = screen.getByRole("link", { name: "Driver, part beta, gate" });
    const supervisor = screen.getByRole("link", { name: "Supervisor" });
    expect(driver.element().getAttribute("href")).toBe(`/${environmentId}/driver-2`);
    expect(supervisor.element().getAttribute("href")).toBe(`/${environmentId}/supervisor-1`);
    await expect.element(driver).toHaveAttribute("aria-current", "page");
    expect(supervisor.element().hasAttribute("aria-current")).toBe(false);

    // Arrow keys walk Run, then its two role rows.
    const runRowId = runRow(screen).element().getAttribute("data-sidebar-row");
    expect(runRow(screen).element().getAttribute("data-sidebar-parent")).toBe("folder:acme");
    expect(driver.element().getAttribute("data-sidebar-parent")).toBe(runRowId);
    expect(supervisor.element().getAttribute("data-sidebar-parent")).toBe(runRowId);

    expect(runRow(screen).element().textContent).toContain(title);
    expect(screen.getByText("Wave 2 of 3 · Spend unknown", { exact: true }).query()).not.toBeNull();
    await expect.element(runRow(screen)).toHaveAccessibleName(`${title} pair, Running`);

    runRow(screen).element().focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/${environmentId}/driver-2`),
    );
  });

  it.each([
    {
      name: "a person is needed",
      flags: [{ kind: "needs-person" as const, raw: "needs-person" }],
      label: `${title} pair, Needs you, 1 flag`,
    },
    {
      name: "a running pair has a flag that is not a question",
      flags: [{ kind: "heartbeat-late" as const, raw: "heartbeat-late" }],
      label: `${title} pair, Running · 1 flag`,
    },
    { name: "nothing is flagged", flags: [], label: `${title} pair, Running` },
  ])("marks the Run row as needing you only when $name", async ({ flags, label }) => {
    using stack = new DisposableStack();
    const { group } = setup(stack, { run: pair({ flags }) });
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    await expect.element(runRow(screen)).toHaveAccessibleName(label);
    expect(runRow(screen).element().textContent?.includes("Needs you")).toBe(
      label.includes("Needs you"),
    );
  });

  it("shows a role with no session yet with its activity and no link", async () => {
    using stack = new DisposableStack();
    const run = pair({
      roles: { driver: role("driver", []), supervisor: role("supervisor", ["supervisor-1"]) },
    });
    const { group } = setup(stack, { run });
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    const driver = screen.getByTestId("sidebar-run-driver-row");
    await expect.element(driver).toHaveAccessibleName("Driver, part beta, gate, no session yet");
    expect(driver.element().tagName).not.toBe("A");
    expect(driver.element().hasAttribute("href")).toBe(false);
    expect(driver.element().textContent).toContain("part beta, gate");
    expect(screen.getByRole("link", { name: "Supervisor" }).query()).not.toBeNull();
  });

  it("copies the attach command for a role that runs only in a terminal", async () => {
    using stack = new DisposableStack();
    const attachCommand = "tmux -S /tmp/tmux-1000/default attach -t %42";
    const run = pair({
      roles: {
        driver: { ...role("driver", []), paneId: "%42", attachCommand },
        supervisor: role("supervisor", ["supervisor-1"]),
      },
    });
    const { group } = setup(stack, { run });
    const copy = stack.use(vi.mocked(writeTextToClipboard).mockResolvedValue(true));
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    const driver = screen.getByRole("button", {
      name: "Open driver in terminal, part beta, gate",
    });
    await expect.element(driver).toBeVisible();
    expect(driver.element().hasAttribute("href")).toBe(false);
    await userEvent.click(driver);
    expect(copy).toHaveBeenCalledWith(attachCommand, "command");
  });

  it("drops the wave from the third line when the initiative is missing from live state", async () => {
    using stack = new DisposableStack();
    const { group } = setup(stack, { initiative: null });
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Spend unknown", { exact: true })).toBeInTheDocument();
    expect(runRow(screen).element().textContent).not.toContain("Wave");
    expect(runRow(screen).element().textContent).toContain(title);
  });

  it.each([
    {
      name: "ready",
      options: {},
      drop: { label: "Drop initiative…", disabled: undefined, detail: undefined },
    },
    {
      name: "dispatch missing",
      options: { live: liveState(pair(), { dispatch: readiness("missing") }) },
      drop: {
        label: "Drop initiative…",
        disabled: true,
        detail: "Dispatch isn't installed on devbox",
      },
    },
    {
      name: "no permission",
      options: { permission: false },
      drop: {
        label: "Drop initiative…",
        disabled: true,
        detail: "You don't have permission to drop initiatives here",
      },
    },
    { name: "live state loading", options: { live: null }, drop: null },
    {
      name: "an environment without runs support",
      options: { live: withoutRuns(liveState(pair())) },
      drop: null,
    },
  ])("offers Drop initiative on the Run row's menu: $name", async ({ options, drop }) => {
    using stack = new DisposableStack();
    const { show, group } = setup(stack, options);
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={vi.fn()}
          />
        </ul>
      </SidebarProvider>,
    );
    await userEvent.click(runRow(screen), { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const items = show.mock.lastCall![0];
    expect(items.map((item) => item.label)).toContain("Open driver in terminal");
    const dropItem = items.find((item) => item.label === "Drop initiative…");
    if (drop === null) {
      expect(dropItem).toBeUndefined();
    } else {
      expect(dropItem).toBeDefined();
      expect(dropItem!.disabled).toBe(drop.disabled);
      expect(dropItem!.detail).toBe(drop.detail);
    }
  });

  it("hands the initiative to the confirm when Drop is chosen from the Run row", async () => {
    using stack = new DisposableStack();
    const { environmentId, show, group } = setup(stack);
    const onDropInitiative = vi.fn();
    await using screen = await render(
      <SidebarProvider>
        <ul>
          <SidebarRunGroup
            group={group}
            folded={false}
            routeRole={null}
            onDropInitiative={onDropInitiative}
          />
        </ul>
      </SidebarProvider>,
    );
    show.mockImplementation(
      async (items) => items.find((item) => item.label === "Drop initiative…")!.id,
    );
    await userEvent.click(runRow(screen), { button: "right" });
    await vi.waitFor(() => expect(onDropInitiative).toHaveBeenCalledTimes(1));
    expect(onDropInitiative).toHaveBeenCalledWith({ environmentId, slug, title });
    expect(screen.router!.state.location.pathname).toBe("/");
  });
});

describe("SidebarInitiativeFolderHeader actions", () => {
  function header(
    environmentId: EnvironmentId,
    layout: "list" | "projects",
    onDropInitiative: ((request: unknown) => void) | undefined,
  ) {
    return (
      <SidebarProvider>
        <ul>
          <SidebarInitiativeFolderHeader
            initiative={{ key: `${environmentId}:${slug}`, environmentId, slug, label: title }}
            layout={layout}
            project={null}
            projectName={null}
            collapsed={false}
            status={null}
            onToggle={vi.fn()}
            onContextMenu={vi.fn()}
            onDropInitiative={onDropInitiative}
          />
        </ul>
      </SidebarProvider>
    );
  }

  const menuItems = (screen: Awaited<ReturnType<typeof render>>) =>
    screen.getByRole("menuitem").all();

  it.each(["list", "projects"] as const)(
    "offers Drop initiative from the actions menu in %s and hands it to the confirm, keeping the entry",
    async (layout) => {
      using stack = new DisposableStack();
      const { environmentId } = setup(stack);
      const onDropInitiative = vi.fn();
      await using screen = await render(header(environmentId, layout, onDropInitiative));
      const actions = screen.getByRole("button", { name: "Initiative actions", exact: true });
      await userEvent.click(actions);
      await expect.element(screen.getByRole("menuitem", { name: "Open board" })).toBeVisible();
      expect(menuItems(screen).map((item) => item.element().textContent)).toEqual([
        "Open board",
        "Drop initiative…",
      ]);
      await userEvent.click(screen.getByRole("menuitem", { name: "Drop initiative…" }));
      expect(onDropInitiative).toHaveBeenCalledExactlyOnceWith({ environmentId, slug, title });

      // The drop's outcome arrives later through live state; until then it can be retried here.
      await expect.element(screen.getByTestId("sidebar-initiative-folder")).toBeInTheDocument();
      await userEvent.click(actions);
      const again = screen.getByRole("menuitem", { name: "Drop initiative…" });
      await expect.element(again).toBeVisible();
      expect(again.element().getAttribute("aria-disabled")).not.toBe("true");
    },
  );

  it.each([
    { name: "a drop handler", handler: vi.fn(), actions: 1 },
    { name: "no drop handler", handler: undefined, actions: 0 },
  ])("keeps the wave link and board button names with $name", async ({ handler, actions }) => {
    using stack = new DisposableStack();
    const { environmentId } = setup(stack);
    await using screen = await render(header(environmentId, "projects", handler));
    await expect
      .element(screen.getByRole("link", { name: `Open board for ${title}`, exact: true }))
      .toBeInTheDocument();
    expect(screen.getByTestId("sidebar-initiative-board-link").all()).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Initiative actions", exact: true }).all(),
    ).toHaveLength(actions);
  });

  it.each([
    {
      name: "dispatch is missing",
      options: { live: liveState(pair(), { dispatch: readiness("missing") }) },
      reason: "Dispatch isn't installed on devbox",
    },
    {
      name: "the user lacks permission",
      options: { permission: false },
      reason: "You don't have permission to drop initiatives here",
    },
  ])("offers Drop disabled with the reason when $name", async ({ options, reason }) => {
    using stack = new DisposableStack();
    const { environmentId } = setup(stack, options);
    const onDropInitiative = vi.fn();
    await using screen = await render(header(environmentId, "list", onDropInitiative));
    await userEvent.click(screen.getByRole("button", { name: "Initiative actions", exact: true }));
    const drop = screen.getByRole("menuitem", { name: /^Drop initiative…/ });
    await expect.element(drop).toBeVisible();
    await expect.element(drop).toHaveAttribute("aria-disabled", "true");
    expect(drop.element().textContent).toBe(`Drop initiative…${reason}`);
    await userEvent.click(drop, { force: true });
    expect(onDropInitiative).not.toHaveBeenCalled();
  });

  it.each([
    { name: "live state is loading", options: { live: null } },
    {
      name: "the environment does not support runs",
      options: { live: withoutRuns(liveState(pair())) },
    },
  ])("offers only Open board while $name", async ({ options }) => {
    using stack = new DisposableStack();
    const { environmentId } = setup(stack, options);
    await using screen = await render(header(environmentId, "list", vi.fn()));
    await userEvent.click(screen.getByRole("button", { name: "Initiative actions", exact: true }));
    await expect.element(screen.getByRole("menuitem", { name: "Open board" })).toBeVisible();
    expect(menuItems(screen).map((item) => item.element().textContent)).toEqual(["Open board"]);
  });
});

describe("SidebarFoldedGroupRow", () => {
  it("reads its name and thread count, exposes its expanded state, and toggles by key", async () => {
    const onToggle = vi.fn();
    const row = (threadCount: number, expanded: boolean) => (
      <ul>
        <SidebarFoldedGroupRow
          groupKey="local:billing"
          label="Billing revamp"
          threadCount={threadCount}
          expanded={expanded}
          onToggle={onToggle}
        />
      </ul>
    );
    await using screen = await render(row(1, false));
    const button = screen.getByRole("button", { name: /^Billing revamp/ });
    await expect.element(button).toHaveTextContent("Billing revamp1 thread");
    await expect.element(button).toHaveAttribute("aria-expanded", "false");
    expect(button.element().getAttribute("data-sidebar-parent")).toBe("shelf:settled");

    await screen.rerender(row(3, true));
    await expect.element(button).toHaveTextContent("Billing revamp3 threads");
    await expect.element(button).toHaveAttribute("aria-expanded", "true");

    button.element().focus();
    await userEvent.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("local:billing");
  });
});
