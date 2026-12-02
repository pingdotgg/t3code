import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListResult,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  answers: [] as ReadonlyArray<readonly [EnvironmentId, IssueListResult]>,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
      {
        environmentId: "env-2",
        label: "Alienware-Yao",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueList: (() => ({
    answers: state.answers,
    isPending: false,
    error: null,
    refresh: () => {},
    reload: () => {},
    retry: () => {},
  })) as never,
}));

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.answers = [];
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

describe("IssuesPage project errors", () => {
  it("identifies the environment that failed when both have the same project", async () => {
    setup();
    const healthy: IssueListResult = {
      trackers: [
        {
          tracker: IssueTrackerKind.make("github"),
          host: "github.com",
          projectCount: 1,
          capabilities: null,
          configured: true,
          detail: null,
        },
      ],
      entries: [],
      errors: [],
      nextCursors: {},
      viewers: {},
    };
    const detail = "GitHub CLI is not installed.";
    state.answers = [
      [EnvironmentId.make("env-1"), healthy],
      [
        EnvironmentId.make("env-2"),
        {
          ...healthy,
          trackers: healthy.trackers.map((tracker) => ({ ...tracker, configured: false, detail })),
          errors: [
            { projectId: ProjectId.make("project-1"), projectTitle: "y3code", message: detail },
          ],
        },
      ],
    ];
    await using screen = await render(<IssuesPage />);

    await expect
      .element(screen.getByText(`Alienware-Yao · y3code: ${detail}`, { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText(`Local · y3code: ${detail}`, { exact: true }))
      .not.toBeInTheDocument();
  });
});

describe("IssuesPage shortcuts", () => {
  it("closes the active issue tab on the right panel close shortcut", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });
});
