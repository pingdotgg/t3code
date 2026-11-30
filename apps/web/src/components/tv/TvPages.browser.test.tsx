import {
  AuthAccessReadScope,
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  WS_METHODS,
  type IssueListState,
  type PullRequestLinkedThreadsResult,
  type ScopedThreadRef,
  type PullRequestListInput,
  type RepositoryIdentity,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { useState } from "react";
import { enumerateDays, formatTokens } from "@t3tools/shared/usageFormat";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import { readBrowserClientSettings } from "~/clientPersistenceStorage";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";
import { I18nProvider } from "~/i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";
import "~/index.css";
import { gitEnvironment } from "~/state/git";
import { threadEnvironment } from "~/state/threads";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { TvIssuesPage } from "./TvIssuesPage";
import { TvPullRequestsPage } from "./TvPullRequestsPage";
import { TvSettingsPage } from "./TvSettingsPage";
import { TvUsagePage } from "./TvUsagePage";
import { TvShell } from "./TvShell";
import {
  expectDarkTvPopup,
  expectInside,
  tvTestId,
  tvTestLightTheme,
  tvTestProjects,
  tvTestProvider,
  tvTestThread,
  tvTestViewport,
} from "./tvTestFixtures";

const hostAccess = vi.hoisted(() => ({
  canRead: false,
  query: vi.fn(() => "auth-access"),
}));

const prHost = vi.hoisted(() => ({
  write: false,
  secondary: false,
  secondaryOffline: false,
  rowsChanged: false,
  queries: vi.fn(),
  head: "head1234",
  loadedHead: "head1234",
  drafts: new Map<number, boolean>(),
  linked: [] as PullRequestLinkedThreadsResult["threads"],
  action: vi.fn(),
  refreshList: vi.fn(),
  refreshDetail: vi.fn(),
  refreshLinks: vi.fn(),
  commands: new Map<unknown, ReturnType<typeof vi.fn>>(),
}));

const fixtureHost = {
  environmentId: tvTestId,
  entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "Living room host" } },
  connection: { phase: "connected", error: null },
  label: "Living room host",
  serverConfig: {
    environment: { capabilities: { issues: true, pullRequests: true } },
    providers: [tvTestProvider],
    settings: DEFAULT_SERVER_SETTINGS,
  },
} as const;
const secondaryId = EnvironmentId.make("tv-test-secondary");
const secondaryHost = { ...fixtureHost, environmentId: secondaryId, label: "Workshop host" };
const repositoryIdentity = {
  provider: SourceControlProviderKind.make("github"),
  canonicalKey: "github.com/example/tv",
  locator: {
    source: "git-remote",
    remoteUrl: "https://github.com/example/tv",
    remoteName: "origin",
  },
} satisfies RepositoryIdentity;
const originProject = { ...tvTestProjects[0]!, repositoryIdentity };
const secondaryProject = {
  ...originProject,
  environmentId: secondaryId,
  id: ProjectId.make("secondary-project"),
  title: "TV mirror",
};

vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online",
    environments: prHost.secondary
      ? [
          fixtureHost,
          prHost.secondaryOffline
            ? { ...secondaryHost, connection: { phase: "disconnected" } }
            : secondaryHost,
        ]
      : [fixtureHost],
  }),
  useEnvironmentProviders: () =>
    new Map([
      [tvTestId, [tvTestProvider]],
      [secondaryId, [tvTestProvider]],
    ]),
  useEnvironment: (id: EnvironmentId) => (id === secondaryId ? secondaryHost : fixtureHost),
}));
vi.mock("~/state/presentation", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...original,
    environmentPresentations: {
      ...original.environmentPresentations,
      presentationsWithProvidersAtom: Atom.make(() => new Map([[tvTestId, fixtureHost]])),
    },
  };
});
vi.mock("~/state/entities", () => ({
  useProjects: () =>
    prHost.secondary
      ? [originProject, secondaryProject, ...tvTestProjects.slice(1)]
      : tvTestProjects,
  useQuietThreadShells: () => tvTestProjects.map((_, index) => tvTestThread(index)),
  useEnvironmentThreadRefs: () => [],
  useVisibleThreadShells: (enabled = true) =>
    enabled ? [tvTestThread(0), tvTestThread(1), tvTestThread(2), tvTestThread(3)] : [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useServerConfigs: () => new Map(),
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: (_id: unknown, scope: string) =>
    (scope === AuthAccessReadScope && hostAccess.canRead) ||
    (scope === AuthOrchestrationOperateScope && prHost.write),
  readEnvironmentScope: (_id: unknown, scope: string) =>
    scope === AuthOrchestrationOperateScope && prHost.write,
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("~/state/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/auth")>();
  return {
    ...original,
    authEnvironment: { ...original.authEnvironment, accessChanges: hostAccess.query },
  };
});
vi.mock("~/state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/server")>();
  const { Atom } = await import("effect/reactivity");
  return {
    ...original,
    environmentServerConfigsAtom: Atom.make(() => new Map([[tvTestId, fixtureHost.serverConfig]])),
  };
});
vi.mock("~/state/git", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/git")>();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...original,
    gitEnvironment: {
      ...original.gitEnvironment,
      preparePullRequestThread: {
        ...original.gitEnvironment.preparePullRequestThread,
        permissionAtom: () => (prHost.write ? allowed : denied),
      },
    },
  };
});
vi.mock("~/components/pullRequest/usePullRequestDetail", () => ({
  pullRequestPanelReference: (row: {
    projectId: ProjectId;
    repository: string;
    number: number;
  }) => ({
    projectId: row.projectId,
    repository: row.repository,
    number: row.number,
  }),
  usePullRequestDetail: (environmentId: EnvironmentId, reference: { number: number }) => {
    prHost.queries(environmentId, reference);
    const [, setRefresh] = useState(0);
    return {
      detail: {
        state: "open",
        headSha: prHost.head,
        isDraft: prHost.drafts.get(reference.number) ?? reference.number === 2,
        capabilities: { actions: ["ready", "draft", "merge"] },
        mergeCapabilities: { squash: true },
        viewerPermissions: {
          comment: false,
          verdicts: ["approve"],
          actions: ["ready", "draft", "merge"],
        },
        reviewers: [{ login: "reviewer" }],
        reviewThreads: [{ isResolved: false }],
        checks: [
          "Format",
          "Typecheck",
          "Lint",
          "Unit tests",
          "Browser tests",
          "Web build",
          "Locales",
          "Mobile",
        ].map((name) => ({ name, status: "success" })),
      },
      detailQuery: {
        isPending: false,
        refresh: () => {
          prHost.refreshDetail();
          setRefresh((count) => count + 1);
        },
      },
      activityQuery: { isPending: false, refresh: () => {} },
      canWriteSourceControl: prHost.write,
    };
  },
}));
vi.mock("~/state/pullRequests", async () => {
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    usePullRequestHostList: ([target]: readonly {
      environmentId: EnvironmentId;
      input: PullRequestListInput;
    }[]) => {
      const [, setRefresh] = useState(0);
      const row = (number: number, title: string) => ({
        environmentId: EnvironmentId.make("tv-test"),
        projectId: ProjectId.make("project"),
        repository: "example/tv",
        number,
        title,
        url: `https://github.com/example/tv/pull/${number}`,
        headBranch: "feat/mate-tv-remote",
        baseBranch: "main",
        state: "open",
        isDraft: prHost.drafts.get(number) ?? number === 2,
        reviewDecision: "review-required",
        additions: 56,
        deletions: 12,
      });
      const entries =
        target?.input.filters?.draft === "only"
          ? [row(2, "Draft wake fix")]
          : [
              row(1, "Ship TV pages"),
              row(2, "Draft wake fix"),
              ...Array.from({ length: 20 }, (_, index) =>
                row(
                  index + 3,
                  "Prevent the disconnected workspace from hiding agent updates after a network change",
                ),
              ),
            ];
      const samePrOnMirror = {
        ...row(1, "TV mirror PR"),
        environmentId: secondaryId,
        projectId: secondaryProject.id,
      };
      return {
        data: {
          entries: prHost.secondary
            ? prHost.rowsChanged
              ? [samePrOnMirror]
              : [...entries, samePrOnMirror]
            : entries,
          errors: [],
        },
        isPending: false,
        retry: () => {},
        refresh: () => {
          prHost.refreshList();
          setRefresh((count) => count + 1);
        },
      };
    },
    pullRequestEnvironment: {
      comment: { permissionAtom: () => denied },
      submitReview: { permissionAtom: () => (prHost.write ? allowed : denied) },
      runAction: {
        tag: WS_METHODS.pullRequestsRunAction,
        permissionAtom: () => (prHost.write ? allowed : denied),
      },
      linkedThreads: () => "pr-links",
      diff: ({ input }: { input: { cacheHeadSha?: string } }) => `pr-diff:${input.cacheHeadSha}`,
    },
  };
});
vi.mock("~/state/issues", () => ({
  issueEnvironment: { detail: ({ input }: { input: { key: string } }) => input.key },
  useIssueList: ([target]: readonly { input: { state: IssueListState; query?: string } }[]) => {
    const row = (key: string, title: string, category: "open" | "closed", name: string) => ({
      projectId: ProjectId.make("project"),
      projectTitle: "TV",
      key,
      displayKey: `#${key}`,
      scope: "example/tv",
      host: "example.com",
      tracker: "github",
      title,
      url: `https://example.com/issues/${key}`,
      state: { category, name },
      labels: [{ name: "TV remote" }, { name: "UX" }],
      assignees: [],
      commentCount: 0,
      updatedAt: "2026-09-01",
    });
    const entries = [
      row("1", "Voice shortcuts", "open", "Open"),
      row("2", "Recover after wake", "open", "In Progress"),
      row("3", "TV setup", "closed", "Done"),
      ...Array.from({ length: 20 }, (_, index) =>
        row(
          String(index + 4),
          "Prevent a stale connection from obscuring a long model selection",
          "open",
          "Backlog",
        ),
      ),
    ].filter(
      (entry) =>
        entry.state.category === target?.input.state &&
        (!target.input.query ||
          entry.title.toLowerCase().includes(target.input.query.toLowerCase())),
    );
    return {
      answers: [[EnvironmentId.make("tv-test"), { entries, errors: [], nextCursors: {} }]],
      refresh: () => {},
      retry: () => {},
    };
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (input: unknown) => {
    const [, setRefresh] = useState(0);
    return {
      data:
        input === "pr-links"
          ? { threads: prHost.linked }
          : input === `pr-diff:${prHost.loadedHead}`
            ? {
                patch:
                  "diff --git a/view.ts b/view.ts\n--- a/view.ts\n+++ b/view.ts\n@@ -1 +1,2 @@\n-const enabled = false;\n+const enabled = true;\n+export { enabled };\n",
              }
            : input === "1" || input === "2"
              ? {
                  title: input === "2" ? "Recover after wake" : "Voice shortcuts",
                  url: "https://example.com/issues/2",
                  state: { name: input === "2" ? "In Progress" : "Open" },
                  labels: [],
                  assignees: [],
                  commentCount: 0,
                  body: [
                    "## Problem",
                    "Resume the **WebSocket** session.",
                    "- Preserve the current thread.",
                    "- Restore the last `turnId`.",
                    "[Connection notes](https://example.com/docs)",
                    ...Array.from(
                      { length: 30 },
                      () => "A lengthy issue body must not push dispatch out of view.",
                    ),
                  ].join("\n\n"),
                }
              : null,
      isPending:
        input === "auth-access" ||
        (typeof input === "string" &&
          input.startsWith("pr-diff:") &&
          input !== `pr-diff:${prHost.loadedHead}`),
      isSuccess: input === `pr-diff:${prHost.loadedHead}`,
      refresh: () => {
        if (input === "pr-links") {
          prHost.refreshLinks();
          setRefresh((count) => count + 1);
        }
      },
    };
  },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { tag?: string }) =>
    command.tag === WS_METHODS.pullRequestsRunAction
      ? prHost.action
      : (prHost.commands.get(command) ?? vi.fn()),
}));
vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({}),
  useVcsPullAction: () => ({}),
}));
vi.mock("~/hooks/useT3ProjectFileScripts", () => ({
  useT3ProjectFileState: () => ({ status: "missing", file: null, scripts: [] }),
}));
vi.mock("~/speech/useEnvironmentSpeechInput", () => ({
  useVoiceTranscriptionDestination: () => ({ label: null }),
}));
vi.mock("~/components/settings/AddEnvironmentDialog", () => ({
  AddEnvironmentDialog: () => null,
}));
vi.mock("~/state/usage", () => ({
  useUsage: (window: UsageSummaryInput) => ({
    shown: {
      window,
      merged: {
        totalTokens: window.resolution === "hour" ? 120 : 2500,
        uncachedInputTokens: 100,
        cachedInputTokens: 20,
        cacheCreationTokens: 0,
        outputTokens: 0,
        sessions: 2,
        models: [],
        daily: enumerateDays(window.sinceDay, window.untilDay).map((day, index) => ({
          day,
          totalTokens: [125, 265, 180, 410, 530, 290, 700][index % 7],
        })),
        hourly: [],
      },
    },
  }),
}));

function setupPrHost() {
  prHost.write = true;
  prHost.queries.mockClear();
  prHost.drafts.clear();
  prHost.linked = [
    {
      id: tvTestThread(1).id,
      projectId: tvTestThread(1).projectId,
      title: tvTestThread(1).title,
      archivedAt: null,
      settled: true,
    },
  ];
  prHost.action.mockReset();
  prHost.refreshList.mockClear();
  prHost.refreshDetail.mockClear();
  prHost.refreshLinks.mockClear();
  const link = vi.fn(async ({ input }: { input: { threadId: ScopedThreadRef["threadId"] } }) => {
    const thread = [tvTestThread(0), tvTestThread(2), tvTestThread(3)].find(
      (entry) => entry.id === input.threadId,
    );
    prHost.linked = [
      ...prHost.linked,
      {
        id: input.threadId,
        projectId: thread?.projectId ?? tvTestProjects[0]!.id,
        title: thread?.title ?? "New PR thread",
        archivedAt: null,
      },
    ];
    return AsyncResult.success(undefined);
  });
  const unlink = vi.fn(async ({ input }: { input: { threadId: ScopedThreadRef["threadId"] } }) => {
    prHost.linked = prHost.linked.filter((thread) => thread.id !== input.threadId);
    return AsyncResult.success(undefined);
  });
  const prepare = vi.fn(async () =>
    AsyncResult.success({
      branch: "pr-1",
      worktreePath: "/worktrees/pr-1",
      isOnPullRequestHead: true,
    }),
  );
  const create = vi.fn(async (_target: { input: { threadId: ScopedThreadRef["threadId"] } }) =>
    AsyncResult.success(undefined),
  );
  const start = vi.fn(async (_target: { input: { message: { text: string } } }) =>
    AsyncResult.success(undefined),
  );
  prHost.commands.set(threadEnvironment.linkPullRequest, link);
  prHost.commands.set(threadEnvironment.unlinkPullRequest, unlink);
  prHost.commands.set(gitEnvironment.preparePullRequestThread, prepare);
  prHost.commands.set(threadEnvironment.create, create);
  prHost.commands.set(threadEnvironment.startTurn, start);
  return {
    link,
    unlink,
    prepare,
    create,
    start,
    [Symbol.dispose]() {
      prHost.write = prHost.secondary = prHost.secondaryOffline = prHost.rowsChanged = false;
      prHost.head = prHost.loadedHead = "head1234";
      prHost.drafts.clear();
      prHost.linked = [];
      prHost.commands.clear();
    },
  };
}

function expectStackedRows(rows: Element[]) {
  expect(rows.length).toBeGreaterThan(2);
  for (const [index, row] of rows.entries()) {
    const bounds = row.getBoundingClientRect();
    expect(bounds.height).toBeGreaterThan(48);
    const previous = rows[index - 1]?.getBoundingClientRect();
    if (previous) expect(bounds.top).toBeGreaterThan(previous.bottom);
    for (const [childIndex, child] of Array.from(row.children).entries()) {
      const box = child.getBoundingClientRect();
      expect(box.bottom).toBeLessThan(bounds.bottom);
      const sibling = row.children[childIndex - 1];
      if (sibling) expect(box.top).toBeGreaterThan(sibling.getBoundingClientRect().bottom);
    }
  }
}

it("keeps PR rows and diff separate at 720p, and disables read-only mutations", async () => {
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>,
    { router: "/tv/pull-requests" },
  );
  await expect.element(screen.getByRole("heading", { name: "Ship TV pages" })).toBeVisible();
  expect(screen.container.querySelector("select")).toBeNull();
  await screen.getByRole("combobox", { name: "Project", exact: true }).click();
  const projectList = page.getByRole("listbox", { name: "Project", exact: true });
  await expect.element(projectList).toBeVisible();
  expectDarkTvPopup(projectList.element());
  await userEvent.keyboard("{Escape}");
  await expect.element(projectList).not.toBeInTheDocument();
  const files = screen.getByRole("combobox", { name: "Diff file" });
  await files.click();
  await page.getByRole("option", { name: "view.ts" }).click();
  await expect.element(files).toHaveAttribute("aria-expanded", "false");
  expectStackedRows(screen.getByRole("button", { name: /example\/tv/ }).elements());
  const diff = screen.getByRole("heading", { name: "Changed files" });
  const merge = screen.getByRole("button", { name: "Merge PR" });
  expectInside(diff.element());
  await vi.waitFor(() => {
    const content = screen.container.querySelector("diffs-container");
    expect(content).not.toBeNull();
    expect(content!.getBoundingClientRect().top).toBeLessThan(
      merge.element().getBoundingClientRect().top - 32,
    );
  });
  await userEvent.click(screen.getByRole("button", { name: "Drafts" }));
  await expect.element(screen.getByRole("heading", { name: "Draft wake fix" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Merge PR" })).toBeDisabled();
});

it("updates both PR draft states, keeps their controls above the fold and reports host errors", async () => {
  using _host = setupPrHost();
  await using _viewport = await tvTestViewport();
  const publish = Promise.withResolvers<void>();
  prHost.action.mockImplementation(
    async ({ input }: { input: { number: number; action: "draft" | "ready" } }) => {
      if (input.action === "ready") await publish.promise;
      prHost.drafts.set(input.number, input.action === "draft");
      return AsyncResult.success(undefined);
    },
  );
  await using screen = await render(
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>,
    { router: "/tv/pull-requests" },
  );
  await screen.getByRole("button", { name: /Draft wake fix/ }).click();
  const ready = screen.getByRole("button", { name: "Mark ready for review" });
  const draft = screen.getByRole("button", { name: "Convert to draft" });
  const merge = screen.getByRole("button", { name: "Merge PR" });
  const linkExisting = screen.getByRole("button", { name: "Link existing thread" });
  const startThread = screen.getByRole("button", { name: "Start a thread for this PR" });
  const unlink = screen.getByRole("button", { name: "Unlink", exact: true });
  const scroll = ready.element().closest(".overflow-y-auto")!;
  for (const control of [ready, linkExisting, startThread, unlink])
    expectInside(control.element(), scroll);
  expect(ready.element().getBoundingClientRect().bottom).toBeLessThan(
    linkExisting.element().getBoundingClientRect().top,
  );
  expect(linkExisting.element().getBoundingClientRect().right).toBeLessThan(
    startThread.element().getBoundingClientRect().left,
  );
  await expect.element(merge).toBeDisabled();
  await ready.click();
  await expect
    .element(screen.getByRole("button", { name: "Updating pull request…" }))
    .toBeDisabled();
  expect(prHost.action).toHaveBeenLastCalledWith({
    environmentId: tvTestId,
    input: {
      projectId: tvTestProjects[0]!.id,
      repository: "example/tv",
      number: 2,
      action: "ready",
    },
  });
  await act(() => publish.resolve());
  await expect.element(draft).toBeEnabled();
  await expect.element(merge).toBeEnabled();
  await expect
    .element(
      screen.getByRole("button", { name: /Draft wake fix/ }).getByText("Open", { exact: true }),
    )
    .toBeVisible();
  expect(prHost.refreshList).toHaveBeenCalledTimes(1);
  expect(prHost.refreshDetail).toHaveBeenCalledTimes(1);
  prHost.action.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("The host denied this transition."))),
  );
  await draft.click();
  await expect
    .element(screen.getByRole("alert").getByText("The host denied this transition."))
    .toBeVisible();
  await draft.click();
  expect(prHost.action).toHaveBeenLastCalledWith({
    environmentId: tvTestId,
    input: {
      projectId: tvTestProjects[0]!.id,
      repository: "example/tv",
      number: 2,
      action: "draft",
    },
  });
  await expect.element(ready).toBeEnabled();
  await expect.element(merge).toBeDisabled();
});

it("opens and unlinks a linked PR thread", async () => {
  using host = setupPrHost();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>,
    { router: "/tv/pull-requests" },
  );
  const link = screen.getByRole("link", { name: "Review the release Settled" });
  await link.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/tv/tv-test/thread-1"),
  );
  await act(() => screen.router!.navigate({ to: "/tv/pull-requests" }));
  await screen.getByRole("button", { name: "Unlink", exact: true }).click();
  await expect.element(link).not.toBeInTheDocument();
  expect(host.unlink).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({
      threadId: tvTestThread(1).id,
      repository: "example/tv",
      number: 1,
    }),
  });
  expect(prHost.refreshLinks).toHaveBeenCalledTimes(1);
});

it("links an existing thread without opening the keyboard or clicking through the TV overlay", async () => {
  using host = setupPrHost();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>,
    { router: "/tv/pull-requests" },
  );
  const trigger = screen.getByRole("button", { name: "Link existing thread" });
  const dialog = page.getByRole("dialog", { name: "Link existing thread" });
  const search = dialog.getByRole("searchbox");
  await trigger.click();
  await expect.element(dialog).toBeVisible();
  expectDarkTvPopup(dialog.element());
  expect(search.element()).not.toBe(document.activeElement);
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(dialog).not.toBeInTheDocument();
  expect(window.y3TvBack?.()).toBe(false);
  const bounds = trigger.element().getBoundingClientRect();
  await trigger.click();
  const backdrop = document.querySelector("[data-tv-modal-backdrop]")!;
  const click = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    clientX: bounds.x + 2,
    clientY: bounds.y + 2,
  });
  await act(() => {
    backdrop.dispatchEvent(click);
  });
  expect(click.defaultPrevented).toBe(true);
  await expect.element(dialog).not.toBeInTheDocument();
  expect(host.link).not.toHaveBeenCalled();
  await trigger.click();
  await expect
    .element(dialog.getByRole("button", { name: /Review the release/ }))
    .not.toBeInTheDocument();
  const choices = dialog.getByRole("list").getByRole("button").elements();
  expect(choices.slice(0, 2).every((choice) => choice.textContent?.includes("Y3 Code"))).toBe(true);
  await search.fill("Reconnect");
  await expect
    .element(dialog.getByRole("button", { name: /Refine the MateTV workspace/ }).first())
    .not.toBeInTheDocument();
  await dialog.getByRole("button", { name: /Reconnect after wake/ }).click();
  expect(host.link).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({
      threadId: tvTestThread(2).id,
      url: "https://github.com/example/tv/pull/1",
      source: "manual",
    }),
  });
  expect(prHost.refreshLinks).toHaveBeenCalledTimes(1);
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/tv/tv-test/thread-2"),
  );
});

it("starts a linked agent thread on the PR checkout and dismisses the project picker first on Back", async () => {
  using host = setupPrHost();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>,
    { router: "/tv/pull-requests" },
  );
  await screen.getByRole("button", { name: "Start a thread for this PR" }).click();
  const dialog = page.getByRole("dialog", { name: "Start a thread for this PR" });
  const project = dialog.getByRole("combobox", { name: "Project" });
  const instructions = dialog.getByRole("textbox", { name: "Additional instructions (optional)" });
  await expect.element(project).toHaveTextContent("Y3 Code");
  expect(instructions.element()).not.toBe(document.activeElement);
  await project.click();
  const picker = page.getByRole("listbox", { name: "Project" });
  await expect.element(picker).toBeVisible();
  expectDarkTvPopup(picker.element());
  expect(window.y3TvBack?.()).toBe(true);
  await expect.element(picker).not.toBeInTheDocument();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Fix CI and review comments" }).click();
  await instructions.fill("Prioritize the failing web check.");
  await dialog.getByRole("button", { name: "Start thread", exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  const threadId = host.create.mock.calls[0]?.[0]?.input.threadId;
  expect(threadId).toBeTruthy();
  expect(host.prepare).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: {
      cwd: "/repo/y3-code",
      reference: "https://github.com/example/tv/pull/1",
      mode: "worktree",
      threadId,
    },
  });
  expect(host.create).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({
      threadId,
      projectId: tvTestProjects[0]!.id,
      branch: "pr-1",
      worktreePath: "/worktrees/pr-1",
    }),
  });
  expect(host.link).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({ threadId, number: 1 }),
  });
  expect(host.start).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({
      threadId,
      message: expect.objectContaining({
        text: expect.stringContaining("Investigate failing CI checks"),
      }),
    }),
  });
  expect(host.start.mock.calls[0]?.[0]?.input.message.text).toContain(
    "Prioritize the failing web check.",
  );
  expect(host.create).toHaveBeenCalledBefore(host.link);
  expect(host.link).toHaveBeenCalledBefore(host.start);
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/tv/tv-test/${threadId}`),
  );
});

it("lights touch-size TV controls and retains the same hover rule outside media queries", async () => {
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvIssuesPage />
    </TvShell>,
    { router: "/tv/issues" },
  );
  const refresh = screen.getByRole("button", { name: "Refresh", exact: true });
  await userEvent.hover(refresh);
  await vi.waitFor(() => {
    expect(getComputedStyle(refresh.element()).borderTopColor).toBe("rgba(218, 192, 255, 0.52)");
    expect(getComputedStyle(refresh.element()).boxShadow).toContain("rgba(139, 92, 246, 0.22)");
  });
  const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
  expect(
    rules.some(
      (rule) =>
        rule instanceof CSSStyleRule &&
        rule.selectorText.includes("data-tv-surface") &&
        rule.selectorText.includes(":hover") &&
        rule.selectorText.includes('[role="option"]') &&
        rule.style.borderColor === "rgba(218, 192, 255, 0.52)",
    ),
  ).toBe(true);
});

it("keeps issue rows separate and dispatch visible beside a long Markdown description at 720p", async () => {
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvIssuesPage />
    </TvShell>,
    { router: "/tv/issues" },
  );
  const dispatch = screen.getByRole("heading", { name: "Dispatch this issue to an agent" });
  await expect.element(dispatch).toBeVisible();
  expectInside(dispatch.element().closest("section")!);
  expectInside(screen.getByRole("button", { name: "Dispatch and start a thread" }).element());
  expect(screen.container.querySelector("select")).toBeNull();
  const host = screen.getByRole("combobox", { name: "Execution host and project" });
  await host.click();
  const hosts = page.getByRole("listbox", { name: "Execution host and project" });
  await expect.element(hosts).toBeVisible();
  expectInside(hosts.element());
  expectDarkTvPopup(hosts.element());
  const { x, y, width, height } = dispatch.element().getBoundingClientRect();
  const position = { x: x + width / 2, y: y + height / 2 };
  const backdrop = document.elementFromPoint(position.x, position.y);
  expect(backdrop?.hasAttribute("data-tv-select-backdrop")).toBe(true);
  await page.elementLocator(backdrop!).click({ position });
  await expect.element(hosts).not.toBeInTheDocument();
  expectStackedRows(screen.getByRole("button", { name: /^#\d+ · TV/ }).elements());
  await userEvent.click(screen.getByRole("button", { name: "In progress", exact: true }));
  await expect.element(screen.getByRole("heading", { name: "Recover after wake" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Problem" })).toBeVisible();
  await expect.element(screen.getByText("WebSocket", { exact: true })).toBeVisible();
  expect(screen.getByText("WebSocket", { exact: true }).element().tagName).toBe("STRONG");
  await userEvent.fill(screen.getByRole("searchbox"), "voice");
  await expect.element(screen.getByText("No issues match this view.")).toBeVisible();
});

it("keeps an explicit Issue execution host pinned and resumes the same launch or link after switching issues", async () => {
  using _host = setupPrHost();
  prHost.secondary = true;
  const failure = AsyncResult.failure<undefined, Error>(Cause.fail(new Error("Reply lost")));
  const start = vi
    .fn<
      (input: {
        environmentId: EnvironmentId;
        input: StartThreadTurnInput;
      }) => Promise<AsyncResult.AsyncResult<undefined, Error>>
    >()
    .mockResolvedValueOnce(failure)
    .mockResolvedValue(AsyncResult.success(undefined));
  const link = vi
    .fn()
    .mockResolvedValueOnce(failure)
    .mockResolvedValue(AsyncResult.success(undefined));
  prHost.commands.set(threadEnvironment.startTurn, start);
  prHost.commands.set(threadEnvironment.linkIssue, link);
  const view = () => (
    <TvShell>
      <TvIssuesPage />
    </TvShell>
  );
  await using screen = await render(view(), { router: "/tv/issues" });
  const selector = screen.getByRole("combobox", { name: "Execution host and project" });
  await selector.click();
  await page.getByRole("option", { name: "Workshop host · TV mirror" }).click();
  prHost.secondaryOffline = true;
  await screen.rerender(view());
  await expect.element(selector).toHaveTextContent("Workshop host · TV mirror (unavailable)");
  const send = screen.getByRole("button", { name: "Dispatch and start a thread" });
  await expect.element(send).toBeDisabled();
  expect(start).not.toHaveBeenCalled();

  prHost.secondaryOffline = false;
  await screen.rerender(view());
  await send.click();
  const retryDispatch = screen.getByRole("button", { name: "Retry dispatch" });
  await expect.element(retryDispatch).toBeVisible();
  const first = start.mock.calls[0]![0];
  expect(first.environmentId).toBe(secondaryId);
  expect(first.input.commandId).toBeDefined();
  const selectIssue = async (name: RegExp) => screen.getByRole("button", { name }).click();
  await selectIssue(/#2 · TV.*Recover after wake/s);
  await selectIssue(/#1 · TV.*Voice shortcuts/s);
  await retryDispatch.click();
  expect(start.mock.calls[1]![0]).toEqual(first);
  const retryLink = screen.getByRole("button", { name: "Retry issue link" });
  await expect.element(retryLink).toBeVisible();
  await selectIssue(/#2 · TV.*Recover after wake/s);
  await selectIssue(/#1 · TV.*Voice shortcuts/s);
  await retryLink.click();
  expect(start).toHaveBeenCalledTimes(2);
  expect(link).toHaveBeenCalledTimes(2);
  expect(link.mock.calls[0]).toEqual(link.mock.calls[1]);
  expect(link).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: secondaryId,
      input: expect.objectContaining({ threadId: first.input.threadId }),
    }),
  );
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/tv/${secondaryId}/${first.input.threadId}`,
    ),
  );
});

it("waits for the current PR diff and prevents confirmation after a head change", async () => {
  using host = setupPrHost();
  const view = () => (
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>
  );
  await using screen = await render(view(), { router: "/tv/pull-requests" });
  const merge = screen.getByRole("button", { name: "Merge PR", exact: true });
  await expect.element(merge).toBeEnabled();
  await merge.click();
  const confirm = page.getByRole("button", { name: "Confirm", exact: true });
  await expect.element(confirm).toBeEnabled();

  prHost.head = "head-next";
  await screen.rerender(view());
  await expect.element(confirm).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(merge).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Approve PR" })).toBeDisabled();
  expect(host.start).not.toHaveBeenCalled();
  expect(prHost.action).not.toHaveBeenCalled();

  prHost.loadedHead = prHost.head;
  await screen.rerender(view());
  await merge.click();
  prHost.action.mockResolvedValue(AsyncResult.success(undefined));
  await confirm.click();
  expect(prHost.action).toHaveBeenCalledWith({
    environmentId: tvTestId,
    input: expect.objectContaining({ action: "merge", expectedHeadSha: "head-next" }),
  });
});

it("binds Git controls to an explicit checkout and resolves scoped PR links on the originating host", async () => {
  using _host = setupPrHost();
  prHost.secondary = true;
  const view = () => (
    <TvShell>
      <TvPullRequestsPage />
    </TvShell>
  );
  await using screen = await render(view(), { router: "/tv/pull-requests" });
  await expect.element(screen.getByRole("heading", { name: "Ship TV pages" })).toBeVisible();
  const pull = screen.getByRole("button", { name: "Pull", exact: true });
  await expect.element(pull).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /#1 · example\/tv.*Ship TV pages/s }).click();
  await expect.element(screen.getByText("Git checkout: Y3 Code · Living room host")).toBeVisible();
  prHost.rowsChanged = true;
  await screen.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect.element(pull).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("heading", { name: "TV mirror PR" }))
    .not.toBeInTheDocument();

  prHost.rowsChanged = false;
  const selectedProject = { environmentId: secondaryId, projectId: secondaryProject.id };
  const scopedView = () => (
    <TvShell>
      <TvPullRequestsPage
        key="scoped"
        selectedUrl="https://github.com/example/tv/pull/1"
        selectedProject={selectedProject}
      />
    </TvShell>
  );
  await screen.rerender(scopedView());
  await expect.element(screen.getByRole("heading", { name: "TV mirror PR" })).toBeVisible();
  await expect.element(screen.getByText("Git checkout: TV mirror · Workshop host")).toBeVisible();
  expect(prHost.queries).toHaveBeenLastCalledWith(
    secondaryId,
    expect.objectContaining({ projectId: selectedProject.projectId, number: 1 }),
  );
});

it("shows project activity and quotas without clipping at 720p, and changes the usage window", async () => {
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvUsagePage />
    </TvShell>,
    { router: "/tv/usage" },
  );
  await expect.element(screen.getByText(formatTokens(2500), { exact: true })).toBeVisible();
  const activity = screen
    .getByRole("heading", { name: "Project activity" })
    .element()
    .closest("section")!;
  expectInside(activity);
  for (const project of tvTestProjects) {
    const label = screen.getByText(project.title, { exact: true }).element();
    expectInside(label, label.parentElement!.parentElement!);
  }
  expectInside(screen.getByRole("meter", { name: "Weekly quota" }).element());
  await userEvent.click(screen.getByRole("button", { name: "Today" }));
  await expect.element(screen.getByText("120", { exact: true })).toBeVisible();
});

it("shows limited host access without requesting the authorized-client stream", async () => {
  hostAccess.canRead = false;
  hostAccess.query.mockClear();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvSettingsPage />
    </TvShell>,
    { router: "/tv/settings" },
  );
  await expect
    .element(
      screen.getByText("This connection does not have permission to view authorized clients."),
    )
    .toBeVisible();
  expect(hostAccess.query).not.toHaveBeenCalled();
  const pairing = screen
    .getByRole("heading", { name: "Pair this TV" })
    .element()
    .closest("section")!;
  expectInside(pairing);
  expectInside(screen.getByRole("heading", { name: "Host access" }).element());
  await expect
    .element(screen.getByText(/Loading from host|Loading authorized clients/))
    .not.toBeInTheDocument();
});

it("opens dark standby settings above the bottom edge in a light document at 720p", async () => {
  using _theme = tvTestLightTheme();
  const key = "t3.tv.display.v1";
  const original = localStorage.getItem(key);
  using _storage = {
    [Symbol.dispose]() {
      if (original === null) localStorage.removeItem(key);
      else localStorage.setItem(key, original);
    },
  };
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <TvShell>
      <TvSettingsPage />
    </TvShell>,
    { router: "/tv/settings" },
  );
  await screen.getByRole("button", { name: "TV display and appearance" }).click();
  const sound = screen.getByRole("button", { name: "Task completion sound" });
  await expect.element(sound).toHaveAttribute("aria-pressed", "true");
  await sound.click();
  await expect.element(sound).toHaveAttribute("aria-pressed", "false");
  expect(JSON.parse(localStorage.getItem(key)!).completionSoundEnabled).toBe(false);
  await expect.element(screen.getByRole("button", { name: "Preview chime" })).toBeEnabled();
  expect(screen.container.querySelector("select")).toBeNull();
  for (const [name, option] of [
    ["Enter standby after", "10 min"],
    ["Time per standby slide", "30 sec"],
  ] as const) {
    const trigger = screen.getByRole("combobox", { name });
    trigger.element().scrollIntoView({ block: "end" });
    await trigger.click();
    const list = page.getByRole("listbox", { name });
    await expect.element(list).toBeVisible();
    expectInside(list.element());
    expectDarkTvPopup(list.element());
    const choice = list.getByRole("option", { name: option });
    expect(choice.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await choice.click();
    await expect.element(trigger).toHaveTextContent(option);
    await expect.element(list).not.toBeInTheDocument();
  }
});

it("offers a retry when an authorized host does not send the initial access snapshot", async () => {
  hostAccess.canRead = true;
  using _scope = {
    [Symbol.dispose]() {
      hostAccess.canRead = false;
    },
  };
  using _timers = fakeTimers();
  await using screen = await render(
    <TvShell>
      <TvSettingsPage />
    </TvShell>,
    { router: "/tv/settings" },
  );
  await expect.element(screen.getByText("Loading authorized clients")).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(screen.getByRole("status").element().textContent).toContain("The host has not responded");
  await expect.element(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  await expect.element(screen.getByText("Loading authorized clients")).not.toBeInTheDocument();
});

it("stores quick replies locally and restores them when revisiting the voice panel", async () => {
  const key = "t3.tv.display.v1";
  const original = localStorage.getItem(key);
  localStorage.removeItem(key);
  using _storage = {
    [Symbol.dispose]() {
      if (original === null) localStorage.removeItem(key);
      else localStorage.setItem(key, original);
    },
  };
  await using screen = await render(
    <TvShell paired={false}>
      <TvSettingsPage />
    </TvShell>,
    { router: "/tv/settings" },
  );
  await userEvent.click(screen.getByRole("button", { name: "Voice and quick replies" }));
  await userEvent.fill(
    screen.getByRole("textbox", { name: "New quick reply" }),
    "Inspect CI failures",
  );
  await userEvent.click(screen.getByRole("button", { name: "Add quick reply" }));
  await userEvent.click(screen.getByRole("button", { name: "TV display and appearance" }));
  await userEvent.click(screen.getByRole("button", { name: "Voice and quick replies" }));
  const reply = screen.getByRole("button", { name: "Remove quick reply: Inspect CI failures" });
  await expect.element(reply).toBeVisible();
  await userEvent.click(reply);
  await expect.element(reply).not.toBeInTheDocument();
});

it("switches the TV display language immediately and saves it as a client setting", async () => {
  using _languages = vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-Hans-CN"]);
  const key = "t3code:client-settings:v1";
  const original = localStorage.getItem(key);
  await ensureClientSettingsHydrated();
  const initialLanguage = getClientSettings().language;
  await using _settings = {
    async [Symbol.asyncDispose]() {
      await updateClientSettings({ language: initialLanguage });
      await whenLocaleReady();
      if (original === null) localStorage.removeItem(key);
      else localStorage.setItem(key, original);
    },
  };
  await updateClientSettings({ language: "en" });
  startI18n();
  await whenLocaleReady();
  await using _viewport = await tvTestViewport();
  await using screen = await render(
    <I18nProvider>
      <TvShell>
        <TvSettingsPage />
      </TvShell>
    </I18nProvider>,
    { router: "/tv/settings" },
  );
  await userEvent.click(screen.getByRole("button", { name: "TV display and appearance" }));
  const language = screen.getByRole("group", { name: "Language" });
  await expect
    .element(language.getByRole("button", { name: "English", pressed: true }))
    .toBeVisible();
  await userEvent.click(language.getByRole("button", { name: "中文（简体）" }));
  await expect.element(screen.getByRole("heading", { name: "大屏字号与外观" })).toBeVisible();
  expect(document.documentElement.lang).toBe("zh");
  expect(readBrowserClientSettings()?.language).toBe("zh");
  await expect.element(screen.getByRole("link", { name: /议题/ })).toBeVisible();
  const settings = screen.getByRole("link", { name: "设置" }).element();
  const indicator = getComputedStyle(settings, "::before");
  expect(indicator.width).toBe("3.5px");
  expect(indicator.height).toBe("32px");
  expect(indicator.backgroundImage).toContain("rgb(255, 179, 221)");
  expect(indicator.backgroundImage).toContain("rgb(120, 232, 250)");

  const localizedLanguage = screen.getByRole("group", { name: "语言" });
  await userEvent.click(localizedLanguage.getByRole("button", { name: "English" }));
  await expect
    .element(language.getByRole("button", { name: "English", pressed: true }))
    .toBeVisible();
  await userEvent.click(language.getByRole("button", { name: "System default" }));
  await expect
    .element(localizedLanguage.getByRole("button", { name: "系统默认", pressed: true }))
    .toBeVisible();
  expect(document.documentElement.lang).toBe("zh");
  expect(readBrowserClientSettings()?.language).toBe("system");
});
