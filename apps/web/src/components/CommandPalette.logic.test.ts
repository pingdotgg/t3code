import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import type { Thread } from "../types";
import { REQUIREMENTS_PANEL_REF } from "../rightPanelStore";
import { makeThreadFixture } from "../test-fixtures";
import {
  buildNestedSearchItems,
  buildProjectActionItems,
  buildThreadActionItems,
  filterCommandPaletteGroups,
  reduceCommandPaletteUiState,
  resolveAddProjectEntry,
  resolveCommandPaletteReferenceRoute,
  createCommandPaletteSearchState,
  reduceCommandPaletteSearchState,
  type CommandPaletteUiState,
} from "./CommandPalette.logic";

describe("reduceCommandPaletteUiState", () => {
  it("starts a new session when a shortcut replaces the active mode", () => {
    let state: CommandPaletteUiState = {
      open: false,
      mode: "command",
      openIntent: null,
      session: 0,
    };
    state = reduceCommandPaletteUiState(state, { _tag: "OpenNewThreadIn" });
    expect(state).toMatchObject({ open: true, openIntent: { kind: "new-thread-in" }, session: 1 });
    state = reduceCommandPaletteUiState(state, { _tag: "ToggleMode", mode: "files" });
    expect(state).toMatchObject({ mode: "files", openIntent: null, session: 2 });
    state = reduceCommandPaletteUiState(state, { _tag: "OpenAddProject" });
    expect(state).toMatchObject({
      mode: "command",
      openIntent: { kind: "add-project" },
      session: 3,
    });
  });
});

describe("resolveAddProjectEntry", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");

  it("asks for an environment when there is a choice or no connected default", () => {
    expect(
      resolveAddProjectEntry([{ environmentId: local }, { environmentId: remote }], local),
    ).toEqual({ kind: "choose-environment" });
    expect(resolveAddProjectEntry([{ environmentId: local }], null)).toEqual({
      kind: "choose-environment",
    });
  });
});

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("buildThreadActionItems", () => {
  it("orders groups by their best match, so a strong thread is not under a weak action", () => {
    const action = (value: string, title: string) => ({
      kind: "action" as const,
      value,
      searchTerms: [title],
      title,
      icon: null,
      run: async () => undefined,
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [makeThread({ title: "Upgrade to pnpm 12" })],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const labels = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [
          { value: "actions", label: "Actions", items: [action("action:upload", "Upload file")] },
        ],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems,
      }).map((group) => group.label);

    expect(labels("upgrade")).toEqual(["Threads"]);
    expect(labels("upl")).toEqual(["Actions"]);
    // A short query still finds a command by a keyword it equals.
    const prGroups = filterCommandPaletteGroups({
      activeGroups: [
        {
          value: "actions",
          label: "Actions",
          items: [
            {
              kind: "action",
              value: "action:open-prs",
              searchTerms: ["Open pull requests", "pr", "prs", "review"],
              title: "Open pull requests",
              icon: null,
              run: async () => undefined,
            },
            action("action:project", "Project settings"),
          ],
        },
      ],
      query: "pr",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });
    expect(prGroups.flatMap((group) => group.items.map((item) => item.value))).toEqual([
      "action:open-prs",
      "action:project",
    ]);
    expect(labels("up")).toEqual(["Actions", "Threads"]);
    expect(labels("pnpm up")).toEqual(["Threads"]);
  });

  it("reuses a thread's search subject across builds", () => {
    const threads = [makeThread({ title: "Upgrade to pnpm 12" })];
    const build = () =>
      buildThreadActionItems({
        threads,
        projectByKey: new Map(),
        icon: null,
        runThread: async () => undefined,
      })[0]?.threadSearch;

    expect(build()).toBe(build());
  });

  it("hides subagent threads and delegated tasks but keeps forks", () => {
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: parentId, title: "Parent" }),
        makeThread({
          id: delegatedId,
          title: "Delegated task",
          delegatedFrom: {
            environmentId: LOCAL_ENVIRONMENT_ID,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThread({
          id: ThreadId.make("subagent"),
          title: "Subagent",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThread({
          id: ThreadId.make("fork"),
          title: "Fork",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "fork",
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value).toSorted()).toEqual([
      "thread:environment-local:fork",
      "thread:environment-local:parent",
    ]);
  });

  it("ranks word-start title matches above newer mid-word matches", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("mid-word"),
          title: "Fix oauth redirect",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("word-start"),
          title: "Clean up auth tokens",
          updatedAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("branch-word-start"),
          title: "Refactor login",
          branch: "feature/auth-cleanup",
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "auth",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:environment-local:word-start",
      "thread:environment-local:branch-word-start",
      "thread:environment-local:mid-word",
    ]);
  });

  it("excludes orphan remote delegates and departed handoff copies even outside delegatedUnderParent", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({ id: ThreadId.make("listed"), title: "Deploy fix" }),
        makeThread({
          id: ThreadId.make("orphan-delegate"),
          title: "Deploy fix",
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("archived-parent"),
            title: "Deploy fix",
          },
        }),
        makeThread({
          id: ThreadId.make("departed-copy"),
          title: "Deploy fix",
          handoff: {
            handoffId: "h-1",
            state: "departed",
            environmentId: EnvironmentId.make("env-remote"),
            label: "Remote",
            threadId: ThreadId.make("continued"),
          },
        }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:environment-local:listed"]);
  });

  it("strips home-directory prefixes from project search terms while preserving description", () => {
    const project = {
      id: PROJECT_ID,
      environmentId: LOCAL_ENVIRONMENT_ID,
      title: "Web App",
      displayName: "Web App",
      workspaceRoot: "/Users/theo/code/web-app",
      repositoryIdentity: null,
      defaultModelSelection: null,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      scripts: [],
    };
    const [item] = buildProjectActionItems({
      projects: [project],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });

    expect(item?.description).toBe("/Users/theo/code/web-app");
    expect(item?.searchTerms).toContain("code/web-app");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("theo");
    expect(item?.searchTerms.join(" ").toLowerCase()).not.toContain("users");
  });

  it("does not match scratch threads on the 'No project' placeholder title", () => {
    const scratchProjectId = ProjectId.make("scratch");
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("scratch-1"),
          projectId: scratchProjectId,
          title: "Quick investigation",
        }),
      ],
      projectByKey: new Map([
        [`${LOCAL_ENVIRONMENT_ID}:${scratchProjectId}`, { title: "No project", isScratch: true }],
      ]),
      icon: null,
      runThread: async () => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });

    expect(groups).toEqual([]);
  });
});

it.each(["#10839", "https://github.com/pingdotgg/t3code/pull/10839"])(
  "finds linked threads from PR query %s",
  (query) => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          title: "Implementation",
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 10839,
              url: "https://github.com/pingdotgg/t3code/pull/10839",
              source: "manual",
              linkedAt: "2026-09-08T00:00:00Z",
              snapshot: null,
              stack: null,
            },
          ],
        }),
        makeThread({ id: ThreadId.make("unrelated"), title: "Other work" }),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query,
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: items,
    });
    expect(groups.flatMap((group) => group.items.map((item) => item.title))).toEqual([
      "Implementation",
    ]);
  },
);

describe("command palette search return", () => {
  const picker = { addonIcon: null, groups: [] };

  it("restores each parent query when backing out of nested pickers", () => {
    let state = createCommandPaletteSearchState(">new thread");
    state = reduceCommandPaletteSearchState(state, { type: "push", view: picker });
    expect(state.query).toBe("");
    state = reduceCommandPaletteSearchState(state, { type: "query", query: "remote project" });
    state = reduceCommandPaletteSearchState(state, {
      type: "push",
      view: { ...picker, initialQuery: "~/" },
    });
    expect(state.query).toBe("~/");

    state = reduceCommandPaletteSearchState(state, { type: "query", query: "" });
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe("remote project");
    expect(state.views).toHaveLength(1);
    state = reduceCommandPaletteSearchState(state, { type: "back" });
    expect(state.query).toBe(">new thread");
    expect(state.views).toHaveLength(0);
  });

  it("preserves rich child titles with a plain prefix in nested search suggestions", () => {
    const richTitle = createElement("span", { "data-privacy": "project" }, "Acme Secret Demo");
    const [nested] = buildNestedSearchItems(
      [
        {
          kind: "submenu",
          value: "action:new-thread-in",
          title: "New thread in...",
          searchTerms: ["new thread"],
          icon: null,
          addonIcon: null,
          groups: [
            {
              value: "projects",
              label: "Projects",
              items: [
                {
                  kind: "action",
                  value: "new-thread-in:p1",
                  title: richTitle,
                  searchTitle: "Acme Secret Demo",
                  searchTerms: ["Acme Secret Demo"],
                  icon: null,
                  run: async () => undefined,
                },
              ],
            },
          ],
        },
      ],
      "Acme",
    );

    expect(nested?.title).toBe(richTitle);
    expect(nested?.titlePrefix).toBe("New thread in ");
    expect(nested?.searchTitle).toBe("New thread in Acme Secret Demo");
  });
});

describe("resolveCommandPaletteReferenceRoute", () => {
  const environmentId = EnvironmentId.make("env-1");
  const environments = [
    {
      environmentId,
      serverConfig: { environment: { capabilities: { issues: false } } },
    },
  ];
  const activeThreadRef = {
    environmentId,
    threadId: ThreadId.make("thread-1"),
  };
  const resolveRoute = (
    overrides: Partial<Parameters<typeof resolveCommandPaletteReferenceRoute>[0]>,
  ) =>
    resolveCommandPaletteReferenceRoute({
      pathname: "/bot",
      search: {},
      environments,
      issuesPanelEnvironmentId: null,
      botTargetEnvironmentId: null,
      activeThreadRef: null,
      draftThreadRef: null,
      ...overrides,
    });

  it("binds REQUIREMENTS_PANEL_REF only on /requirements and the Bot ledger view", () => {
    for (const search of [{}, { view: "router" }, { view: "lanes" }, { view: "watchdog" }]) {
      const resolved = resolveRoute({ pathname: "/bot", search, activeThreadRef });
      expect(resolved.isRequirementsLedgerRoute).toBe(false);
      expect(resolved.referencePanelRef).toBe(activeThreadRef);
      expect(resolved.referencePanelRef).not.toBe(REQUIREMENTS_PANEL_REF);
    }

    const requirements = resolveRoute({
      pathname: "/requirements",
      activeThreadRef,
      issuesPanelEnvironmentId: null,
    });
    expect(requirements.isRequirementsLedgerRoute).toBe(true);
    expect(requirements.referencePanelRef).toBe(REQUIREMENTS_PANEL_REF);

    const ledger = resolveRoute({
      pathname: "/bot",
      search: { view: "ledger" },
      activeThreadRef,
      issuesPanelEnvironmentId: null,
      botTargetEnvironmentId: environmentId,
    });
    expect(ledger.isRequirementsLedgerRoute).toBe(true);
    expect(ledger.referencePanelRef).toBe(REQUIREMENTS_PANEL_REF);

    const ledgerWithoutBotTarget = resolveRoute({
      pathname: "/bot",
      search: { view: "ledger" },
      activeThreadRef,
      issuesPanelEnvironmentId: null,
      botTargetEnvironmentId: null,
    });
    expect(ledgerWithoutBotTarget.isRequirementsLedgerRoute).toBe(false);
    expect(ledgerWithoutBotTarget.referencePanelRef).toBe(activeThreadRef);
    expect(ledgerWithoutBotTarget.referencePanelRef).not.toBe(REQUIREMENTS_PANEL_REF);

    const unconfigured = resolveRoute({
      pathname: "/requirements",
      environments: [{ environmentId, serverConfig: null }],
      issuesPanelEnvironmentId: environmentId,
    });
    expect(unconfigured.referencePanelRef).toBeNull();
  });

  it("resolves the fallback environment from the URL, Bot target, then issues capability", () => {
    const otherEnvironmentId = EnvironmentId.make("env-2");
    const missingEnvironmentId = EnvironmentId.make("missing");
    const knownEnvironments = [environmentId, otherEnvironmentId].map((id) => ({
      environmentId: id,
      serverConfig: {},
    }));

    expect(
      resolveRoute({
        pathname: "/requirements",
        search: { environmentId: otherEnvironmentId, detailEnvironmentId: environmentId },
        environments: knownEnvironments,
        issuesPanelEnvironmentId: environmentId,
      }).fallbackEnvironmentId,
    ).toBe(environmentId);

    expect(
      resolveRoute({
        pathname: "/requirements",
        search: { environmentId: missingEnvironmentId },
        environments: knownEnvironments,
        issuesPanelEnvironmentId: otherEnvironmentId,
      }).fallbackEnvironmentId,
    ).toBe(otherEnvironmentId);

    expect(
      resolveRoute({
        pathname: "/bot",
        search: { view: "ledger", env: environmentId },
        environments: knownEnvironments,
        botTargetEnvironmentId: otherEnvironmentId,
        issuesPanelEnvironmentId: otherEnvironmentId,
      }).fallbackEnvironmentId,
    ).toBe(environmentId);

    expect(
      resolveRoute({
        pathname: "/bot",
        search: { view: "ledger", env: missingEnvironmentId },
        environments: knownEnvironments,
        botTargetEnvironmentId: otherEnvironmentId,
        issuesPanelEnvironmentId: environmentId,
      }).fallbackEnvironmentId,
    ).toBe(otherEnvironmentId);

    expect(
      resolveRoute({
        pathname: "/requirements",
        environments: knownEnvironments,
        issuesPanelEnvironmentId: environmentId,
      }).fallbackEnvironmentId,
    ).toBe(environmentId);

    expect(
      resolveRoute({
        pathname: "/issues",
        issuesPanelEnvironmentId: otherEnvironmentId,
      }).fallbackEnvironmentId,
    ).toBe(otherEnvironmentId);
  });
});
