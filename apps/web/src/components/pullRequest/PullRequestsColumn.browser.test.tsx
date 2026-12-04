import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  PullRequestUnavailableError,
  SourceControlProviderKind,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { createRef, type RefObject, useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { mergePullRequestLists, type MergedPullRequestList } from "./pullRequestList.logic";
import type { PullRequestsSearch } from "./usePullRequestListView";

const prPageState = vi.hoisted(() => ({
  noop: () => {},
  search: { involvement: "all", state: "open" } as PullRequestsSearch,
  environments: {
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: { pullRequests: true }, platform: { machine: "linux" } },
        },
      },
    ],
  },
  projects: [] as ReadonlyArray<EnvironmentProject>,
  hostList: {
    data: {
      entries: [],
      providers: [] as PullRequestListResult["providers"],
      viewers: {},
      errors: [],
      truncated: false,
      nextCursors: {},
      truncatedEnvironments: [],
      refinedProjectKeys: new Set<string>(),
    } as MergedPullRequestList,
    error: null as {
      environmentId: EnvironmentId;
      message: string;
      failure: unknown;
    } | null,
    isPending: false,
    observations: [],
    refresh: () => {},
    retry: () => {},
  },
  stats: {
    stats: null,
    isPending: false,
    refresh: () => {},
  },
  turnRefreshes: [] as ReadonlyArray<never>,
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => prPageState.noop) as never,
  useSearch: (() => prPageState.search) as never,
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
  useEnvironments: (() => prPageState.environments) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => prPageState.projects,
  useAllEnvironmentShellsBootstrapped: () => true,
}));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestHostList: (() => prPageState.hostList) as never,
  usePullRequestListStats: (() => prPageState.stats) as never,
  usePullRequestTurnRefreshes: (() => prPageState.turnRefreshes) as never,
  useSharedPullRequestSummary: () => null,
}));

import { act, render } from "../../../test/render";
import {
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { registerCommands } from "../../shortcuts/dispatcher";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import { PullRequestFiltersMenu, PullRequestSearchInput } from "./PullRequestListFilters";
import { PullRequestsColumn } from "./PullRequestsColumn";
import { PullRequestsPage } from "./PullRequestsPage";

import "~/index.css";

function createColumn(maximizedAway: boolean, scrollRef: RefObject<HTMLDivElement | null>) {
  return (
    <PullRequestsColumn
      refreshing={false}
      onRefresh={() => {}}
      searchValue=""
      involvement="all"
      state="open"
      host={undefined}
      hostMenuOptions={[]}
      onInvolvement={() => {}}
      onState={() => {}}
      onHost={() => {}}
      searchInput={<input aria-label="Search pull requests" />}
      sortMenu={null}
      filtersMenu={null}
      savedViewsMenu={null}
      rightPanelControl={null}
      titlebarControls={null}
      rightPanelOpen={maximizedAway}
      maximizedAway={maximizedAway}
      listBody={null}
      scrollRef={scrollRef}
    />
  );
}

function dispatchFindShortcut(target: EventTarget = window) {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("PullRequestsColumn find shortcut", () => {
  it("leaves Cmd/Ctrl+F to the browser while the detail panel is maximized", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    await using screen = await render(createColumn(false, scrollRef));

    await screen.rerender(createColumn(true, scrollRef));
    expect(dispatchFindShortcut().defaultPrevented).toBe(false);

    await screen.rerender(createColumn(false, scrollRef));
    expect(dispatchFindShortcut().defaultPrevented).toBe(true);
    await expect
      .element(screen.getByRole("textbox", { name: "Search pull requests" }))
      .toHaveFocus();
  });

  it("ignores Cmd/Ctrl+F while a dialog is open", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    await using screen = await render(
      <>
        {createColumn(false, scrollRef)}
        <div role="dialog">
          <input aria-label="View name" />
        </div>
      </>,
    );
    const dialogInput = screen.getByRole("textbox", { name: "View name" });
    await userEvent.click(dialogInput);
    expect(dispatchFindShortcut(dialogInput.element()).defaultPrevented).toBe(false);
    await expect.element(dialogInput).toHaveFocus();
  });

  it("ignores Cmd/Ctrl+F while a menu is open", async () => {
    const scrollRef = createRef<HTMLDivElement>();
    await using screen = await render(
      <>
        {createColumn(false, scrollRef)}
        <Menu>
          <MenuTrigger>Sort</MenuTrigger>
          <MenuPopup>
            <MenuItem>Newest</MenuItem>
          </MenuPopup>
        </Menu>
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Sort" }));
    const menu = page.getByRole("menu");
    await expect.element(menu).toHaveFocus();

    expect(dispatchFindShortcut(menu.element()).defaultPrevented).toBe(false);
    await expect.element(menu).toHaveFocus();
    await expect
      .element(screen.getByRole("textbox", { name: "Search pull requests" }))
      .not.toHaveFocus();
  });
});

function CondensedSearchColumn({
  scrollRef,
  onSubmit,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  onSubmit: (value: string) => void;
}) {
  const [query, setQuery] = useState("label:bug");
  return (
    <div style={{ display: "flex", height: 400 }}>
      <PullRequestsColumn
        refreshing={false}
        onRefresh={() => {}}
        searchValue={query}
        involvement="all"
        state="open"
        host={undefined}
        hostMenuOptions={[]}
        onInvolvement={() => {}}
        onState={() => {}}
        onHost={() => {}}
        searchInput={
          <PullRequestSearchInput
            value={query}
            label="Search pull requests"
            placeholder="Search pull requests"
            onChange={setQuery}
            onSubmit={onSubmit}
          />
        }
        sortMenu={null}
        filtersMenu={null}
        savedViewsMenu={null}
        rightPanelControl={null}
        titlebarControls={null}
        rightPanelOpen={false}
        maximizedAway={false}
        listBody={<div style={{ height: 2000 }} />}
        scrollRef={scrollRef}
      />
      <button type="button">Elsewhere</button>
    </div>
  );
}

describe("PullRequestsColumn condensed search", () => {
  it("Escape clears the topbar search before the page's Escape leaves", async () => {
    const onSubmit = vi.fn();
    const scrollRef = createRef<HTMLDivElement>();
    await using _screen = await render(
      <CondensedSearchColumn scrollRef={scrollRef} onSubmit={onSubmit} />,
    );
    // Mirrors the /pull-requests observer, which leaves on an unclaimed Escape.
    const leave = vi.fn();
    using stack = new DisposableStack();
    stack.defer(
      registerCommands(
        {},
        {
          observe: (event, consumed) => {
            if (!consumed && !event.repeat && !event.isComposing && event.key === "Escape") leave();
          },
        },
      ),
    );
    scrollRef.current?.scrollTo({ top: 1000 });
    const searches = page.getByRole("searchbox", { name: "Search pull requests" });
    // The topbar copy comes first and mounts once the header condenses.
    await expect.element(searches.nth(1)).toBeInTheDocument();
    const search = searches.nth(0);
    // Safari ends the composition just before the confirming keydown, reporting only keyCode 229.
    const pressDuringComposition = (key: string) =>
      act(() => {
        for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
          search.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
          search
            .element()
            .dispatchEvent(new KeyboardEvent("keydown", { key, ...composition, bubbles: true }));
        }
      });

    await userEvent.click(search);
    await pressDuringComposition("Enter");
    await pressDuringComposition("Escape");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(leave).not.toHaveBeenCalled();
    await expect.element(search).toHaveValue("label:bug");

    await userEvent.keyboard("{Escape}");
    await expect.element(search).toHaveValue("");
    await expect.element(search).toHaveFocus();
    expect(leave).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    expect(leave).toHaveBeenCalledOnce();

    await userEvent.click(page.getByRole("button", { name: "Elsewhere" }));
    await expect
      .element(page.getByRole("button", { name: "Search pull requests" }))
      .toBeInTheDocument();
  });
});

describe("PullRequestChecksPopover", () => {
  it("keeps clicks inside the popover from selecting the parent row", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <button type="button" onClick={onSelect}>
        <span>Open PR</span>
        <PullRequestChecksPopover
          checksState="failing"
          checks={[
            { name: "Lint", status: "failure", description: null, url: null },
            { name: "Test", status: "success", description: null, url: null },
          ]}
        />
      </button>,
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Checks: Some checks were not successful" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Show all" }));
    await expect.element(page.getByText("Test", { exact: true })).toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByText("Open PR", { exact: true }));
    expect(onSelect).toHaveBeenCalledOnce();
  });
});

describe("PullRequestsPage shortcuts", () => {
  it("ignores right panel shortcuts while a menu is open", async () => {
    useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
    useRightPanelStore.getState().openPullRequest(PULL_REQUESTS_PANEL_REF, {
      environmentId: "env-1",
      projectId: "project-1",
      repository: "owner/repo",
      number: 7,
    });
    using _cleanup = {
      [Symbol.dispose]: () =>
        useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} }),
    };
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<PullRequestsPage />);
    const panelState = () =>
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        PULL_REQUESTS_PANEL_REF,
      );
    await vi.waitFor(() => expect(panelState().isOpen).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: /^Sort pull requests:/ }));
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();

    await act(() => {
      for (const init of [
        { key: "b", ctrlKey: true, altKey: true },
        { key: "w", ctrlKey: true },
      ]) {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }),
        );
      }
    });

    await expect.element(menu).toBeVisible();
    await vi.waitFor(() => {
      const panel = panelState();
      expect(panel.isOpen).toBe(true);
      expect(panel.surfaces).toHaveLength(1);
    });
  });
});

it("opens the failed list environment's settings for a Bitbucket authentication error", async () => {
  const previousError = prPageState.hostList.error;
  using _restore = {
    [Symbol.dispose]: () => {
      prPageState.hostList.error = previousError;
    },
  };
  const failure = new PullRequestUnavailableError({
    reason: "cli-unauthenticated",
    provider: SourceControlProviderKind.make("bitbucket"),
    requirement:
      "Bitbucket rejected the configured credentials. Check them in Settings → Source control & issues.",
  });
  prPageState.hostList.error = {
    environmentId: EnvironmentId.make("env-1"),
    message: failure.message,
    failure,
  };
  await using screen = await render(<PullRequestsPage />);
  await expect
    .element(screen.getByText(/Bitbucket rejected the configured credentials/))
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open settings" }))
    .toHaveAttribute("href", "/settings/source-control?machine=env-1");
});

describe("PullRequestsPage host filter", () => {
  it("keeps other workspace hosts in the provider menu when mounted with a saved host filter", async () => {
    const previousSearch = prPageState.search;
    const previousEnvironments = prPageState.environments.environments;
    const previousProjects = prPageState.projects;
    const previousData = prPageState.hostList.data;
    const env1 = EnvironmentId.make("env-1");
    const env2 = EnvironmentId.make("env-2");
    const project = (
      environmentId: EnvironmentId,
      id: string,
      title: string,
      host: string,
      provider: string,
    ): EnvironmentProject => ({
      id: ProjectId.make(id),
      environmentId,
      title,
      workspaceRoot: `/tmp/${title}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      repositoryIdentity: {
        canonicalKey: `${host}/example/${title}`,
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://${host}/example/${title}.git`,
        },
        provider: SourceControlProviderKind.make(provider),
        displayName: `example/${title}`,
      },
    });
    const answer = (providers: PullRequestListResult["providers"]): PullRequestListResult => ({
      entries: [],
      providers,
      viewers: {},
      errors: [],
      truncated: false,
      nextCursors: {},
    });
    const githubSummary = (projectId: string): PullRequestListResult["providers"][number] => ({
      host: "github.com",
      kind: SourceControlProviderKind.make("github"),
      searchesOnHost: true,
      actions: ["close", "merge"],
      projectCount: 1,
      projectIds: [ProjectId.make(projectId)],
      configured: true,
      detail: null,
    });
    prPageState.environments.environments = [
      ...previousEnvironments,
      {
        environmentId: "env-2",
        label: "Remote",
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: { pullRequests: true }, platform: { machine: "linux" } },
        },
      },
    ];
    prPageState.search = { involvement: "all", state: "open", host: "github.com" };
    prPageState.projects = [
      project(env1, "project-1", "alpha", "github.com", "github"),
      project(env1, "project-2", "beta", "gitlab.com", "gitlab"),
      project(env1, "project-3", "work", "github-work", "github"),
      project(env2, "project-1", "gamma", "dev.azure.com", "azure-devops"),
      project(env2, "project-2", "other", "github-other", "github"),
    ];
    prPageState.hostList.data = mergePullRequestLists([
      [env1, answer([githubSummary("project-3")])],
      [env2, answer([githubSummary("project-2")])],
    ])!;
    using _restore = {
      [Symbol.dispose]: () => {
        prPageState.search = previousSearch;
        prPageState.environments.environments = previousEnvironments;
        prPageState.projects = previousProjects;
        prPageState.hostList.data = previousData;
      },
    };

    await using screen = await render(<PullRequestsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Filter by provider: GitHub" }));
    await expect.element(page.getByRole("menuitemradio", { name: "GitHub" })).toBeVisible();
    await expect.element(page.getByRole("menuitemradio", { name: "GitLab" })).toBeVisible();
    await expect.element(page.getByRole("menuitemradio", { name: "Azure DevOps" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "github-work" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitemradio", { name: "github-other" }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    prPageState.search = { involvement: "all", state: "open", host: "gitlab.com" };
    prPageState.hostList.data = mergePullRequestLists([
      [
        env1,
        answer([
          {
            host: "gitlab.com",
            kind: SourceControlProviderKind.make("gitlab"),
            searchesOnHost: true,
            actions: ["close", "merge"],
            projectCount: 1,
            configured: true,
            detail: null,
          },
        ]),
      ],
    ])!;
    await screen.rerender(<PullRequestsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Filter by provider: GitLab" }));
    await expect.element(page.getByRole("menuitemradio", { name: "GitHub" })).toBeVisible();
    await expect.element(page.getByRole("menuitemradio", { name: "GitLab" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "github-work" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitemradio", { name: "github-other" }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    prPageState.search = {
      involvement: "all",
      state: "open",
      host: "github.com",
      projectId: ProjectId.make("project-1"),
    };
    prPageState.hostList.data = mergePullRequestLists([
      [env1, answer([githubSummary("project-1")])],
    ])!;
    await screen.rerender(<PullRequestsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Filter by provider: GitHub" }));
    await expect.element(page.getByRole("menuitemradio", { name: "GitHub" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "GitLab" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Azure DevOps" }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    prPageState.search = {
      involvement: "all",
      state: "open",
      host: "dev.azure.com",
      environmentId: env2,
      projectId: ProjectId.make("project-1"),
    };
    prPageState.hostList.data = mergePullRequestLists([[env2, answer([])]])!;
    await screen.rerender(<PullRequestsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Filter by provider: Azure DevOps" }));
    await expect.element(page.getByRole("menuitemradio", { name: "Azure DevOps" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "GitHub" }))
      .not.toBeInTheDocument();
  });
});

describe("PullRequestFiltersMenu keyboard focus", () => {
  it("focuses Author and Labels search inputs when opened from the keyboard", async () => {
    const onFilters = vi.fn();
    const Icon = () => null;
    await using screen = await render(
      <PullRequestFiltersMenu
        state="open"
        stateOptions={[{ value: "open", label: "Open", Icon }]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[{ value: "all", label: "All", Icon }]}
        onInvolvement={() => {}}
        filters={{}}
        onFilters={onFilters}
        authorOptions={[
          { actor: { login: "alice", name: null, avatarUrl: null }, count: 1, mergedCount: 0 },
          { actor: { login: "julius", name: null, avatarUrl: null }, count: 2, mergedCount: 2 },
        ]}
        labelOptions={[
          { name: "bug", color: "d73a4a", count: 3 },
          { name: "docs", color: "0075ca", count: 1 },
        ]}
        optionScope={[]}
        host={undefined}
        hostOptions={[]}
        onHost={() => {}}
        server={undefined}
        serverOptions={[]}
        onServer={() => {}}
        projects={[]}
        projectId={undefined}
        projectEnvironmentId={undefined}
        unavailable={new Map()}
        onProject={() => {}}
      />,
      { router: false },
    );

    const filtersButton = screen.getByRole("button", { name: "Filters" });
    filtersButton.element().focus();
    await expect.element(filtersButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    const authorTrigger = page.getByRole("menuitem", { name: /Author/ });
    const labelsTrigger = page.getByRole("menuitem", { name: /Labels/ });
    await expect.element(authorTrigger).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await expect.element(authorTrigger).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");

    const authorSearch = page.getByPlaceholder("Search authors");
    await expect.element(authorSearch).toHaveFocus();

    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(authorSearch).not.toBeInTheDocument();
    await expect.element(authorTrigger).toHaveFocus();

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(authorSearch).toHaveFocus();
    await userEvent.keyboard("jul");
    await expect.element(page.getByRole("menuitemradio", { name: /julius/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: /alice/ }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => {
      expect((authorSearch.element() as HTMLInputElement).selectionStart).toBe(2);
    });

    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onFilters).toHaveBeenLastCalledWith({ author: "julius" });
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(authorTrigger).toHaveFocus();

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(labelsTrigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    const labelsSearch = page.getByPlaceholder("Search labels");
    await expect.element(labelsSearch).toHaveFocus();
    await userEvent.keyboard("docs");
    await expect.element(page.getByRole("menuitemcheckbox", { name: /docs/ })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /bug/ }))
      .not.toBeInTheDocument();

    await userEvent.keyboard("{ArrowDown}{Enter}");
    await vi.waitFor(() => {
      expect(onFilters).toHaveBeenLastCalledWith({ labels: [["docs"]] });
    });

    await userEvent.keyboard("{Escape}");
    await expect.element(labelsTrigger).toHaveFocus();
  });
});
