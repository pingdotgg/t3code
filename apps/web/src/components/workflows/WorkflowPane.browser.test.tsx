import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import WorkflowPane from "./WorkflowPane";

const environmentId = EnvironmentId.make("laptop");
const state = vi.hoisted(() => ({
  linked: [] as ReadonlyArray<string>,
  openThreadPage: null as unknown as (...input: ReadonlyArray<unknown>) => void,
  // Only read for a non-null run; the other cases pass `runId={null}` and keep the real query.
  detail: null as {
    readonly data: null;
    readonly error: string;
    readonly isPending: boolean;
  } | null,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
    },
  };
});
vi.mock(import("../../state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((atom: never) =>
      state.detail === null || atom === null
        ? actual.useEnvironmentQuery(atom)
        : { ...state.detail, refresh: vi.fn() }) as never,
  };
});

vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: ((id: EnvironmentId | null) =>
    new Map(
      id === environmentId
        ? state.linked.map((link) => [EnvironmentId.make(link), "Build box"])
        : [],
    )) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId | null) =>
    id === environmentId ? { environmentId, label: "Laptop" } : null) as never,
}));
// The thread itself is the chat's to render; these tests are about where the pane's button leads.
vi.mock("./WorkflowThreadPane", () => ({
  default: () => null,
  WorkflowThreadTabLabel: () => "Agent",
  useOpenThreadPage: () => state.openThreadPage,
}));

const pane = (env: string | undefined, electron = false) => (
  <WorkflowPane
    environmentId={environmentId}
    runId={null}
    state={{ pane: [{ thread: "thread-2", ...(env === undefined ? {} : { env }) }] }}
    onChange={vi.fn()}
    electron={electron}
  />
);

describe("WorkflowPane", () => {
  it("shows why a reference cannot load instead of Loading forever", async () => {
    state.detail = { data: null, error: "Workflow run not found.", isPending: false };
    await using screen = await render(
      <WorkflowPane
        environmentId={environmentId}
        runId="missing-run"
        state={{ pane: [{ kind: "issue", key: "demo" }] }}
        onChange={vi.fn()}
      />,
    );

    await expect
      .element(screen.getByRole("tabpanel").getByRole("status"))
      .toHaveTextContent("Workflow run not found.");
  });

  it("says a reference without its run cannot load instead of Loading forever", async () => {
    state.detail = null;
    await using screen = await render(
      <WorkflowPane
        environmentId={environmentId}
        runId={null}
        state={{ pane: [{ kind: "issue", key: "demo" }] }}
        onChange={vi.fn()}
      />,
    );

    await expect
      .element(screen.getByRole("tabpanel").getByRole("status"))
      .toHaveTextContent("This link does not say which run this is from.");
  });

  it("opens a thread on a linked environment through the run's environment", async () => {
    state.linked = ["build-box"];
    state.openThreadPage = vi.fn();
    await using screen = await render(pane("build-box"));

    await screen.getByRole("button", { name: "Open as a full thread" }).click();
    expect(state.openThreadPage).toHaveBeenCalledWith(
      { environmentId: "build-box", threadId: "thread-2" },
      environmentId,
    );
  });

  it("opens a thread on the run's own environment directly", async () => {
    state.linked = [];
    state.openThreadPage = vi.fn();
    await using screen = await render(pane(undefined));

    await screen.getByRole("button", { name: "Open as a full thread" }).click();
    expect(state.openThreadPage).toHaveBeenCalledWith(
      { environmentId, threadId: "thread-2" },
      undefined,
    );
  });

  it("offers no full thread on an environment this client cannot reach", async () => {
    state.linked = [];
    state.openThreadPage = vi.fn();
    await using screen = await render(pane("build-box"));

    await expect.element(screen.getByRole("tab", { name: "Agent" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Open as a full thread" }))
      .not.toBeInTheDocument();
  });

  it("keeps its header buttons clear of Windows window controls in Electron", async () => {
    state.linked = [];
    state.openThreadPage = vi.fn();
    document.documentElement.classList.add("wco");
    document.documentElement.style.setProperty("--workspace-native-controls-inset", "140px");
    try {
      await using screen = await render(pane(undefined, true));
      const tablist = screen.getByRole("tablist").element();
      const header = tablist.parentElement;
      expect(header).not.toBeNull();
      expect(header!.classList.contains("drag-region")).toBe(true);
      expect(tablist.classList.contains("[-webkit-app-region:no-drag]")).toBe(true);
      const close = screen.getByRole("button", { name: "Close the pane" }).element();
      expect(close.getBoundingClientRect().right).toBeLessThanOrEqual(
        header!.getBoundingClientRect().right - 140,
      );
    } finally {
      document.documentElement.classList.remove("wco");
      document.documentElement.style.removeProperty("--workspace-native-controls-inset");
    }
  });
});
