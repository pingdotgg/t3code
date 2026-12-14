import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ScheduledTaskList } from "./ScheduledTaskList";

const laptop = EnvironmentId.make("laptop");
const desktop = EnvironmentId.make("desktop");
const base: ScheduledTask = {
  id: ScheduledTaskId.make("base"),
  title: "Base",
  prompt: "Do it",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};
const shared = {
  revision: { at: "2026-11-01T00:00:00.000Z", environmentId: laptop },
  project: { type: "none" },
  excludedEnvironmentIds: [],
};
const task = (id: string, title: string, patch: Partial<ScheduledTask> = {}): ScheduledTask =>
  ({ ...base, id: ScheduledTaskId.make(id), title, ...patch }) as ScheduledTask;

const lists = vi.hoisted(() => new Map<string, unknown>());
const allowed = vi.hoisted(() => ({ atom: null as unknown }));
// Per-machine permission to run a task; a machine not listed follows `allowed`.
const runAllowed = vi.hoisted(() => new Map<string, unknown>());
// The machines Run now was dispatched to, in order.
const runRequests = vi.hoisted(() => [] as string[]);

function environmentEntry(environmentId: EnvironmentId, label: string) {
  return {
    environmentId,
    label,
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: "connected" },
    serverConfig: {
      environment: {
        platform: "linux",
        capabilities: { scheduledTaskRunHistory: true, scheduledTaskGroups: true },
      },
    },
  };
}
const environmentList = [environmentEntry(laptop, "Laptop"), environmentEntry(desktop, "Desktop")];

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: {
      kind: "all",
      label: "All",
      members: [],
      environmentIds: environmentList.map((entry) => entry.environmentId),
    },
    environments: environmentList,
    connectedEnvironments: environmentList,
    environment: environmentList[0],
    groups: [],
    target: null,
    targets: [],
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: environmentList })) as never,
  useEnvironment: ((id: EnvironmentId) =>
    environmentList.find((entry) => entry.environmentId === id) ?? null) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) => {
        const existing = lists.get(environmentId);
        if (existing) return existing;
        const created = Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial());
        lists.set(environmentId, created);
        return created;
      }) as never,
      runScheduledTaskNow: {
        ...actual.serverEnvironment.runScheduledTaskNow,
        permissionAtom: ((id: string) => runAllowed.get(id) ?? allowed.atom) as never,
      },
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        permissionAtom: (() => allowed.atom) as never,
      },
    },
  };
});

vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((_command: unknown, options?: { label?: string }) =>
    async ({ environmentId }: { environmentId: string }) => {
      if (options?.label === "scheduled task run now") runRequests.push(environmentId);
      return AsyncResult.success({ task: base });
    }) as never,
}));

function seed(
  registry: AtomRegistry.AtomRegistry,
  id: EnvironmentId,
  tasks: ScheduledTask[],
  fleetPausedSince: string | null = null,
) {
  lists.set(
    id,
    lists.get(id) ?? Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial()),
  );
  registry.set(
    lists.get(id) as never,
    AsyncResult.success({ tasks, timeZone: "UTC", fleetPausedSince }),
  );
}

function renderList(registry: AtomRegistry.AtomRegistry) {
  return render(
    <RegistryContext.Provider value={registry}>
      <ScheduledTaskList
        environmentId={undefined}
        taskId={undefined}
        actions={{
          onEdit: vi.fn(),
          onDuplicate: undefined,
          onMove: vi.fn(),
          onDeliveries: vi.fn(),
          moveTargetIds: [],
        }}
        onCreate={undefined}
        savedFolders={[]}
        failingOnly={false}
        setFailingOnly={vi.fn()}
      />
    </RegistryContext.Provider>,
  );
}

function setup() {
  lists.clear();
  runAllowed.clear();
  runRequests.length = 0;
  allowed.atom = Atom.make(true);
  const registry = AtomRegistry.make();
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

describe("ScheduledTaskList", () => {
  it("orders rows by what needs attention across machines, one table row each", async () => {
    using ctx = setup();
    seed(ctx.registry, laptop, [
      task("paused", "Paused one", { enabled: false }),
      task("late", "Due later", { nextRunAt: "2027-01-02T00:00:00.000Z" }),
    ]);
    seed(ctx.registry, desktop, [
      task("soon", "Due soon", { nextRunAt: "2027-01-01T00:00:00.000Z" }),
      task("bad", "Broken", { lastRunStatus: "failed", lastRunAt: "2026-12-01T00:00:00.000Z" }),
    ]);
    await using screen = await renderList(ctx.registry);
    const rows = screen.getByRole("table").getByRole("row");
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Broken");
    await expect.poll(() => rows.nth(2).element().textContent).toContain("Due soon");
    await expect.poll(() => rows.nth(3).element().textContent).toContain("Due later");
    await expect.poll(() => rows.nth(4).element().textContent).toContain("Paused one");
    expect(rows.nth(4).getByText("Paused", { exact: true }).elements()).toHaveLength(1);
    expect(rows.elements()).toHaveLength(5);
  });

  it("says which machine a fleet pause holds, and only that one", async () => {
    using ctx = setup();
    seed(ctx.registry, laptop, [task("daily", "Daily")], "2026-12-14T09:00:00.000Z");
    seed(ctx.registry, desktop, [task("hourly", "Hourly")]);
    await using screen = await renderList(ctx.registry);
    await expect.element(screen.getByText("Scheduled tasks paused on Laptop")).toBeVisible();
    expect(screen.getByText("Scheduled tasks paused on Desktop").elements()).toHaveLength(0);
  });

  it("lists a shared task once with a badge for each machine holding it", async () => {
    using ctx = setup();
    const copy = task("everywhere", "Everywhere", { shared: shared as never });
    seed(ctx.registry, laptop, [copy]);
    seed(ctx.registry, desktop, [copy]);
    await using screen = await renderList(ctx.registry);
    const rows = screen.getByRole("table").getByRole("row");
    expect(rows.elements()).toHaveLength(2);
    await expect.poll(() => rows.nth(1).element().textContent).toContain("Everywhere");
    await expect.element(rows.nth(1).getByText("Runs on Laptop")).toBeInTheDocument();
    await expect.element(rows.nth(1).getByText("Runs on Desktop")).toBeInTheDocument();
  });

  it("marks a failed task with the failed badge and a Failing status", async () => {
    using ctx = setup();
    seed(ctx.registry, laptop, [task("bad", "Broken", { lastRunStatus: "failed" })]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    const row = screen.getByRole("table").getByRole("row").nth(1);
    await expect.element(row.getByText("failed", { exact: true })).toBeVisible();
    await expect.element(row.getByText("Failing", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Failing (1)" })).toBeVisible();
  });

  it("names its actions after the task and scrolls sideways inside its own container", async () => {
    using ctx = setup();
    await page.viewport(480, 800);
    seed(ctx.registry, laptop, [task("a", "Review issues")]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    const table = screen.getByRole("table", { name: "Scheduled tasks" });
    await expect.element(table).toBeVisible();
    for (const name of [
      "Run Review issues now",
      "Pause Review issues",
      "Run history for Review issues",
      "Actions for Review issues",
    ]) {
      await expect.element(screen.getByRole("button", { name })).toBeVisible();
    }
    const headers = table.getByRole("columnheader").elements();
    expect(headers.map((header) => header.getAttribute("scope"))).toEqual(Array(6).fill("col"));
    const container = table.element().parentElement!;
    expect(container.scrollWidth).toBeGreaterThan(container.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("folds a healthy Machine care group and reveals a later failure", async () => {
    using ctx = setup();
    const care = task("care", "Check disk", {
      group: "Machine care",
      schedule: { type: "fixed_time", timeOfDay: "09:00" },
      lastRunStatus: "failed",
      runSummary: {
        latestAt: base.createdAt,
        lastSucceededAt: base.createdAt,
        outcomes: ["skipped", "succeeded"],
      },
    });
    seed(ctx.registry, laptop, [care]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    const header = screen.getByRole("button", { name: /Machine care.*1 process normal/ });
    await expect.element(header).toHaveAttribute("aria-expanded", "false");
    await header.click();
    await expect.element(screen.getByText("Up", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: /started, skipped/ })).toBeVisible();
    await header.click();
    seed(ctx.registry, laptop, [
      {
        ...care,
        runSummary: {
          latestAt: base.createdAt,
          lastSucceededAt: base.createdAt,
          outcomes: ["failed"],
        },
      },
    ]);
    await expect.element(screen.getByText("Down", { exact: true })).toBeVisible();
  });

  it("orders folders by their most urgent task, keeping the folder order among equals", async () => {
    using ctx = setup();
    await page.viewport(1280, 800);
    seed(ctx.registry, laptop, [
      task("a", "Healthy one", { group: "Alpha", nextRunAt: "2027-01-02T00:00:00.000Z" }),
      task("d", "Healthy two", { group: "Delta", nextRunAt: "2027-01-01T00:00:00.000Z" }),
      task("b", "Broken b", { group: "Beta", lastRunStatus: "failed" }),
      task("c", "Broken c", { group: "Gamma", lastRunStatus: "failed" }),
    ]);
    seed(ctx.registry, desktop, []);
    await using screen = await renderList(ctx.registry);
    await expect.element(screen.getByRole("table", { name: "Alpha" })).toBeVisible();
    const names = screen
      .getByRole("table")
      .elements()
      .map((table) => table.getAttribute("aria-label"));
    expect(names).toEqual(["Beta", "Gamma", "Alpha", "Delta"]);
    const rows = screen.getByRole("table", { name: "Beta" }).getByRole("row");
    expect(rows.elements()).toHaveLength(2);
  });

  it.each([
    ["a read-only newest copy", desktop, laptop],
    ["a read-only older copy", laptop, desktop],
  ])(
    "runs a shared task only where the machine allows it: %s",
    async (_label, readOnly, runnable) => {
      using ctx = setup();
      runAllowed.set(readOnly, Atom.make(false));
      runAllowed.set(runnable, Atom.make(true));
      // The desktop holds the newer revision, so it is the copy the row edits.
      const copyOn = (id: EnvironmentId, at: string) =>
        task("everywhere", "Everywhere", {
          shared: { ...shared, revision: { at, environmentId: id } } as never,
        });
      seed(ctx.registry, laptop, [copyOn(laptop, "2026-11-01T00:00:00.000Z")]);
      seed(ctx.registry, desktop, [copyOn(desktop, "2026-11-02T00:00:00.000Z")]);
      await using screen = await renderList(ctx.registry);
      const run = screen.getByRole("button", { name: "Run Everywhere now" });
      await expect.element(run).toBeEnabled();
      await userEvent.click(run);
      const name = (id: EnvironmentId) => (id === laptop ? "Laptop" : "Desktop");
      await expect
        .element(page.getByRole("menuitem", { name: `Run on ${name(readOnly)} (read-only)` }))
        .toBeDisabled();
      const item = page.getByRole("menuitem", { name: `Run on ${name(runnable)}`, exact: true });
      await expect.element(item).toBeEnabled();
      await userEvent.click(item);
      await vi.waitFor(() => expect(runRequests).toEqual([runnable]));
    },
  );

  it("disables Run now for a shared task no machine lets this user run", async () => {
    using ctx = setup();
    runAllowed.set(laptop, Atom.make(false));
    runAllowed.set(desktop, Atom.make(false));
    const copy = task("everywhere", "Everywhere", { shared: shared as never });
    seed(ctx.registry, laptop, [copy]);
    seed(ctx.registry, desktop, [copy]);
    await using screen = await renderList(ctx.registry);
    await expect.element(screen.getByRole("button", { name: "Run Everywhere now" })).toBeDisabled();
  });
});
