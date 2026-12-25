import "~/index.css";

import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { SpacePageId, type SpaceRowAgentRun } from "@t2code/contracts/spaces";

import { render } from "../../../../test/render";
import { EditableFakeDatabase } from "../test/editableDatabase";
import { FIXTURE_IDS, fixtureDataSource, fixtureView } from "../test/fixtures";
import { DatabaseHarness, fakeController, testHost, TEST_ENVIRONMENT } from "../test/harness";
import { readyWhen } from "../test/readyWhen";
import RowProperties from "../row/RowProperties";

const state = vi.hoisted(() => ({
  fake: null as unknown,
  buttons: true,
  run: vi.fn(),
  runs: null as unknown,
  shell: null as unknown,
}));

vi.mock(import("../data/ports"), async () => {
  const { fakePortsModule } = await import("../test/fakeDatabase");
  return fakePortsModule(() => state.fake as never) as never;
});
vi.mock(import("../../../state/environments"), async (original) => {
  const { environmentWith } = await import("../test/environment");
  return {
    ...(await original()),
    useEnvironment: (() => environmentWith(true, { agentButtons: state.buttons })) as never,
  };
});
vi.mock(import("../../../state/entities"), async (original) => ({
  ...(await original()),
  useVisibleThreadShells: (() => [
    {
      environmentId: "environment-1",
      id: "thread-1",
      title: "Fix the intro",
      archivedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
      updatedAt: "2026-11-14T00:00:00.000Z",
    },
  ]) as never,
  useProjects: (() => []) as never,
  useAllEnvironmentShellsBootstrapped: () => true,
  useThreadShell: (() => state.shell) as never,
}));
vi.mock(import("../../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("../../../state/spaces"), async (original) => {
  const actual = await original();
  const allowed = Atom.make(true);
  return {
    ...actual,
    useSpacesAvailability: () => "writable",
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      rowAgentRuns: () => state.runs,
      runRowAgent: { label: "run", permissionAtom: () => allowed },
    } as never,
  };
});

const run = (pageId: string): SpaceRowAgentRun => ({
  pageId: SpacePageId.make(pageId),
  propertyId: "run" as never,
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread-1"),
  runId: RunId.make("run-1"),
  createdAt: "2026-12-01T00:00:00.000Z" as never,
});
const started = {
  _tag: "Success",
  value: {
    status: "sent",
    projectId: ProjectId.make("project"),
    threadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
  },
};
const failure = { _tag: "Failure", cause: Cause.fail(new Error("nope")) };

function dataSourceWith(config: unknown) {
  const base = fixtureDataSource();
  return {
    ...base,
    properties: {
      ...base.properties,
      run: { id: "run", name: "Triage", type: "agent_button", config, position: 99 },
    },
  } as never;
}
const withButton = (view: ReturnType<typeof fixtureView>) =>
  ({
    ...view,
    properties: ["title", "status", "run"].map((propertyId) => ({ propertyId, visible: true })),
  }) as never;
const tableWithButton = withButton(fixtureView(FIXTURE_IDS.tableView, "table", "Table", 0));
const boardWithButton = withButton(fixtureView(FIXTURE_IDS.boardView, "board", "Board", 0));

async function mount(
  config: unknown = { prompt: "Triage this bug", label: "Triage" },
  {
    rowPage = false,
    board = false,
    items = [] as SpaceRowAgentRun[],
    shell = null as unknown,
  } = {},
) {
  localStorage.clear();
  localStorage.setItem(
    "t2:spaces:row-run-target",
    JSON.stringify({ [TEST_ENVIRONMENT]: { kind: "thread", threadId: "thread-1" } }),
  );
  state.run.mockReset().mockResolvedValue(started);
  state.shell = shell;
  state.runs = Atom.make(AsyncResult.success({ dataSourceId: FIXTURE_IDS.dataSource, items }));
  const fake = new EditableFakeDatabase({
    rows: 3,
    quietRowWrites: true,
    dataSource: dataSourceWith(config),
    views: [board ? boardWithButton : tableWithButton],
  });
  state.fake = fake;
  const { controller } = fakeController();
  const host = testHost(controller);
  const screen = await render(
    <>
      <DatabaseHarness
        host={host}
        initialViewIds={[board ? FIXTURE_IDS.boardView : FIXTURE_IDS.tableView]}
        layout="page"
      />
      {rowPage ? (
        <RowProperties environmentId={TEST_ENVIRONMENT} pageId={SpacePageId.make("row-1")} />
      ) : null}
    </>,
  );
  return readyWhen({ fake, screen, host }, () =>
    expect.element(page.getByRole(board ? "listitem" : "grid").first()).toBeVisible(),
  );
}
const buttons = () =>
  page.getByRole("gridcell").getByRole("button", { name: "Triage", exact: true });
const runButton = () => page.getByRole("button", { name: "Run", exact: true });

describe("Run agent buttons", () => {
  it("opens the prompt and the remembered session, then sends one run for the row", async () => {
    const { screen } = await mount();
    await using _screen = screen;
    await userEvent.click(buttons().first());
    await expect.element(page.getByText("Triage this bug")).toBeVisible();
    await expect.element(page.getByText("Fix the intro")).toBeVisible();
    await userEvent.click(runButton());
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(1));
    expect(state.run).toHaveBeenCalledWith({
      environmentId: TEST_ENVIRONMENT,
      input: {
        environmentId: TEST_ENVIRONMENT,
        requestId: expect.any(String),
        dataSourceId: FIXTURE_IDS.dataSource,
        pageId: "row-1",
        propertyId: "run",
        target: { kind: "thread", threadId: "thread-1" },
        creationSource: "web",
      },
    });
    await expect.element(runButton()).not.toBeInTheDocument();
  });

  it("runs from a board card without opening the row", async () => {
    const { screen, host } = await mount(undefined, { board: true });
    await using _screen = screen;
    await userEvent.click(page.getByRole("button", { name: "Triage", exact: true }).first());
    await userEvent.click(runButton());
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(1));
    expect(host.openPage).not.toHaveBeenCalled();
  });

  it("sends nothing more while a run is pending, and a retry repeats the request id", async () => {
    const { screen } = await mount();
    await using _screen = screen;
    let finish: (value: unknown) => void = () => {};
    state.run.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await userEvent.click(buttons().first());
    await userEvent.click(runButton());
    await expect.element(runButton()).toBeDisabled();
    await userEvent.click(runButton(), { force: true });
    expect(state.run).toHaveBeenCalledTimes(1);
    finish(failure);
    await expect.element(page.getByRole("alert")).toBeVisible();
    await userEvent.click(runButton());
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(2));
    const [first, second] = state.run.mock.calls.map((call) => call[0].input.requestId);
    expect(second).toBe(first);
  });

  it("starts a new request for each time the popover opens", async () => {
    const { screen } = await mount();
    await using _screen = screen;
    await userEvent.click(buttons().first());
    await userEvent.click(runButton());
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(1));
    await expect.element(runButton()).not.toBeInTheDocument();
    await userEvent.click(buttons().first());
    await userEvent.click(runButton());
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(2));
    const [first, second] = state.run.mock.calls.map((call) => call[0].input.requestId);
    expect(second).not.toBe(first);
  });

  it("shows the status of a row's latest run and links to its session", async () => {
    const { screen } = await mount(undefined, {
      items: [run("row-2")],
      shell: { latestRun: { status: "completed" } },
    });
    await using _screen = screen;
    await expect.element(page.getByRole("link", { name: "Done" })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Done" }))
      .toHaveAttribute("href", expect.stringContaining("thread-1"));
  });

  it("disables a button without a prompt and says why", async () => {
    const { screen } = await mount({ prompt: "" });
    await using _screen = screen;
    await expect
      .element(page.getByRole("gridcell").getByRole("button", { name: "Run agent" }).first())
      .toBeDisabled();
    const trigger = screen.container.querySelector<HTMLElement>(
      '[data-col="run"] [data-slot="tooltip-trigger"]',
    );
    await userEvent.hover(page.elementLocator(trigger!));
    await expect
      .element(page.getByText("Add a prompt in this property's settings first."))
      .toBeVisible();
  });

  it("shows the button and the status on the row page", async () => {
    const { screen } = await mount(undefined, { rowPage: true, items: [run("row-1")] });
    await using _screen = screen;
    const fields = page.getByRole("region", { name: "Row properties" });
    await expect.element(fields.getByRole("button", { name: "Triage" })).toBeVisible();
    await expect.element(fields.getByRole("link", { name: "Status unknown" })).toBeVisible();
  });

  it("offers the type only when the server can run agents on rows", async () => {
    for (const enabled of [false, true]) {
      state.buttons = enabled;
      const { screen } = await mount();
      await using _screen = screen;
      await userEvent.click(page.getByRole("button", { name: "Add a property" }));
      const item = page.getByRole("menuitem", { name: "Run agent" });
      if (enabled) await expect.element(item).toBeVisible();
      else await expect.element(item).not.toBeInTheDocument();
    }
    state.buttons = true;
  });

  it("saves the label and the prompt from the property editor", async () => {
    const { fake, screen } = await mount(undefined, { rowPage: true });
    await using _screen = screen;
    const fields = page.getByRole("region", { name: "Row properties" });
    await userEvent.click(fields.getByRole("button", { name: "Triage property menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Edit property" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Button label" }), "Fix it");
    await userEvent.fill(page.getByRole("textbox", { name: "Prompt" }), "Fix the bug");
    await userEvent.tab();
    const configs = () =>
      fake
        .callsOf("updateSchema")
        .flatMap((call) => call.input.operations as Record<string, unknown>[])
        .map((operation) => operation.config);
    await vi.waitFor(() =>
      expect(configs()).toEqual([
        { prompt: "Triage this bug", label: "Fix it" },
        { prompt: "Fix the bug", label: "Fix it" },
      ]),
    );
  });
});
