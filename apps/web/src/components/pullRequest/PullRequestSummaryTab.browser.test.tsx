import {
  DEFAULT_CLIENT_SETTINGS,
  SourceControlProviderKind,
  type ClientSettings,
  type ExecutionEnvironmentCapabilities,
  type PullRequestCheckLogsResult,
} from "@t3tools/contracts";
import { EnvironmentId, ProjectId, type PullRequestDetailView } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  update: vi.fn(),
  rerunChecks: vi.fn(),
  canUpdate: true,
  canRerunScope: true,
  timestampFormat: "locale" as "locale" | "12-hour" | "24-hour",
  openLink: vi.fn(async () => {}),
  checkLogsRequests: [] as unknown[],
  checkLogsRefresh: vi.fn(),
  checkLogsState: {
    data: null as PullRequestCheckLogsResult | null,
    isPending: false,
    error: null as string | null,
  },
  serverCapabilities: undefined as Partial<ExecutionEnvironmentCapabilities> | undefined,
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __isRerunChecks?: boolean }) =>
    command?.__isRerunChecks ? state.rerunChecks : state.update) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    state.serverCapabilities === undefined
      ? new Map()
      : new Map([
          [
            EnvironmentId.make("environment"),
            { environment: { capabilities: state.serverCapabilities } },
          ],
        ])) as never,
}));
vi.mock(import("~/state/query"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEnvironmentQuery: ((
      atom: { readonly __checkLogsSentinel?: boolean } | null,
      resolve: never,
    ) => {
      const isSentinel = atom !== null && "__checkLogsSentinel" in atom;
      const real = actual.useEnvironmentQuery((isSentinel ? null : atom) as never, resolve);
      if (!isSentinel) return real;
      return {
        data: state.checkLogsState.data,
        isPending: state.checkLogsState.isPending,
        error: state.checkLogsState.error,
        refresh: state.checkLogsRefresh,
      };
    }) as never,
  };
});
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((select?: (settings: ClientSettings) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, timestampFormat: state.timestampFormat };
    return select ? select(settings) : settings;
  }) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      },
      rerunChecks: {
        ...actual.pullRequestEnvironment.rerunChecks,
        __isRerunChecks: true,
        permissionAtom: () => (state.canRerunScope ? allowed : denied),
      },
      checkLogs: ((target: unknown) => {
        state.checkLogsRequests.push(target);
        return { __checkLogsSentinel: true, target };
      }) as never,
    },
  };
});

function setup() {
  state.update.mockReset();
  state.update.mockResolvedValue({ _tag: "Success", value: undefined });
  state.rerunChecks.mockReset();
  state.rerunChecks.mockResolvedValue({
    _tag: "Success",
    value: {
      checks: [
        {
          name: "Unit tests",
          url: "https://github.com/owner/repo/runs/10",
          rerun: true,
          detail: null,
        },
      ],
    },
  });
  state.canUpdate = true;
  state.canRerunScope = true;
  state.timestampFormat = "locale";
  state.openLink.mockClear();
  state.checkLogsRequests.length = 0;
  state.checkLogsRefresh.mockReset();
  state.checkLogsState = { data: null, isPending: false, error: null };
  state.serverCapabilities = undefined;
}

import "~/index.css";
import { act, render as renderUi } from "../../../test/render";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

// The comment filter persists to localStorage, so tests that touch it start and end empty.

const tab = (
  value = detail,
  options?: {
    readonly revealUrl?: string;
    readonly onFixFinding?: (finding: unknown) => void;
    readonly onRefreshChecks?: () => void;
  },
) => (
  <PullRequestSummaryTab
    scrollerRef={() => {}}
    revealUrl={options?.revealUrl}
    environmentId={EnvironmentId.make("environment")}
    threadRef={null}
    reference={value}
    detail={value}
    observedAt={value.observedAt}
    activityPending={false}
    activityError={null}
    {...(options?.onFixFinding ? { onFixFinding: options.onFixFinding as never } : {})}
    onRefresh={() => {}}
    {...(options?.onRefreshChecks ? { onRefreshChecks: options.onRefreshChecks } : {})}
  />
);

async function render(
  value = detail,
  options?: {
    readonly revealUrl?: string;
    readonly onFixFinding?: (finding: unknown) => void;
    readonly onRefreshChecks?: () => void;
  },
) {
  const screen = await renderUi(tab(value, options));
  const { container } = screen;
  const heading = (title: string) => {
    const section = container.querySelector(`section[aria-label="${title}"]`);
    expect(section, `section ${title}`).not.toBeNull();
    return [...section!.querySelectorAll("button")].find(
      (button) => button.querySelector("span")?.textContent === title,
    )!;
  };
  return Object.assign(screen, {
    click: (title: string) => act(async () => heading(title).click()),
    expanded: (title: string) => heading(title).getAttribute("aria-expanded"),
    visibleText: () => container.innerText,
  });
}

it("keeps an unsaved description when collapsed and reopened, and after a failed save", async () => {
  setup();
  state.update.mockResolvedValue({ _tag: "Failure", cause: new Error("offline") });
  await using screen = await render();
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Unsaved description");
  await screen.click("Description");
  expect(screen.expanded("Description")).toBe("false");
  await screen.click("Description");
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");

  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(state.update).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");
});

it("ticks a description checkbox placed after an attachment and edits from the ticked body", async () => {
  setup();
  let finishSave = (_result: unknown) => {};
  state.update.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)));
  const body = "Intro\n\nhttps://example.com/shot.png\n\n## Test plan\n- [ ] First\n- [ ] Second";
  const ticked = body.replace("- [ ] Second", "- [x] Second");
  await using screen = await render({ ...detail, body, observedAt: 1 });
  const boxes = () => screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...boxes()].map((box) => box.disabled)).toEqual([false, false]);

  await userEvent.click(boxes()[1]!);
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "environment",
    input: expect.objectContaining({ number: 1, body: ticked }),
  });
  expect([...boxes()].map((box) => box.checked)).toEqual([false, true]);
  await act(async () => finishSave({ _tag: "Success", value: undefined }));

  // The host has not been read since the save, so the editor starts from the ticked body.
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  expect(screen.container.querySelector("textarea")!.value).toBe(ticked);
});

it("expands Checks by default when checks are failing or running, stays collapsed when passing, and respects user toggle", async () => {
  setup();
  {
    await using passingScreen = await render({
      ...detail,
      url: "https://github.com/owner/repo/pull/101",
      checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
    });
    expect(passingScreen.expanded("Checks")).toBe("false");
  }
  {
    await using failingScreen = await render({
      ...detail,
      url: "https://github.com/owner/repo/pull/102",
      checks: [
        {
          name: "Unit tests",
          status: "failure",
          description: null,
          url: "https://github.com/owner/repo/runs/10",
        },
      ],
    });
    expect(failingScreen.expanded("Checks")).toBe("true");
    await failingScreen.click("Checks");
    expect(failingScreen.expanded("Checks")).toBe("false");
  }
  {
    await using runningScreen = await render({
      ...detail,
      url: "https://github.com/owner/repo/pull/103",
      checks: [
        {
          name: "Build",
          status: "pending",
          description: null,
          url: "https://github.com/owner/repo/runs/11",
        },
      ],
    });
    expect(runningScreen.expanded("Checks")).toBe("true");
  }
});

it("loads check logs on demand, renders ANSI output and in-progress fallback, and preserves Fix and Details", async () => {
  setup();
  const onFixFinding = vi.fn();
  const failedUrl = "https://github.com/owner/repo/runs/201";
  const pendingUrl = "https://github.com/owner/repo/runs/202";
  state.checkLogsState = {
    isPending: false,
    error: null,
    data: {
      checks: [
        {
          name: "Unit tests",
          url: failedUrl,
          log: "\u001b[31mFAIL\u001b[0m src/example.test.ts",
          truncated: true,
          detail: null,
        },
      ],
    },
  };
  await using screen = await render(
    {
      ...detail,
      url: "https://github.com/owner/repo/pull/201",
      checks: [
        { name: "Unit tests", status: "failure", description: "1 failed", url: failedUrl },
        { name: "Build", status: "pending", description: "Running", url: pendingUrl },
      ],
      capabilities: {
        ...detail.capabilities,
        checkLogs: true,
        rerunChecks: true,
      },
      viewerPermissions: {
        ...detail.viewerPermissions,
        rerunChecks: true,
      },
    },
    { onFixFinding },
  );

  // Never fetches check logs until the user asks for them.
  expect(state.checkLogsRequests).toHaveLength(0);

  // Preserves Fix and external Details actions on failing checks.
  await userEvent.click(screen.getByRole("button", { name: "Fix" }));
  expect(onFixFinding).toHaveBeenCalledTimes(1);
  const detailsButtons = screen.container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Details"]',
  );
  expect(detailsButtons).toHaveLength(2);
  await act(async () => detailsButtons[0]!.click());
  expect(state.openLink).toHaveBeenCalledWith(failedUrl);

  // Opening Logs fetches check logs with name + url and renders tailed ANSI output in the sheet.
  await userEvent.click(screen.getByRole("button", { name: "Logs" }).first());
  expect(state.checkLogsRequests).toEqual([
    expect.objectContaining({
      environmentId: "environment",
      input: expect.objectContaining({
        check: "Unit tests",
        url: failedUrl,
        tailLines: 200,
      }),
    }),
  ]);
  const sheet = page.getByRole("dialog");
  await expect.element(sheet).toBeVisible();
  await expect.element(sheet.getByText(/src\/example\.test\.ts/)).toBeVisible();
  await expect.element(sheet.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect.element(sheet.getByRole("button", { name: "Open on GitHub" })).toBeVisible();

  // Close sheet, then inspect a running job returning annotations instead of a live log stream.
  await userEvent.keyboard("{Escape}");
  state.checkLogsState = {
    isPending: false,
    error: null,
    data: {
      checks: [
        {
          name: "Build",
          url: pendingUrl,
          log: null,
          truncated: false,
          detail: "Step 3: waiting for runner",
        },
      ],
    },
  };
  await userEvent.click(screen.getByRole("button", { name: /Build/ }));
  await expect
    .element(page.getByText(/Logs are not available yet while this job is still running/))
    .toBeVisible();
  await expect.element(page.getByText("Step 3: waiting for runner")).toBeVisible();
});

it("gates Re-run actions on capabilities, viewer permissions, server capabilities, and scope", async () => {
  setup();
  const onRefreshChecks = vi.fn();
  const failedUrl = "https://github.com/owner/repo/runs/301";
  const baseFailing: PullRequestDetailView = {
    ...detail,
    url: "https://github.com/owner/repo/pull/301",
    checks: [{ name: "Unit tests", status: "failure", description: null, url: failedUrl }],
    capabilities: { ...detail.capabilities, checkLogs: true, rerunChecks: true },
    viewerPermissions: { ...detail.viewerPermissions, rerunChecks: true },
  };

  {
    await using allowed = await render(baseFailing, { onRefreshChecks });
    await userEvent.click(allowed.getByRole("button", { name: "Re-run", exact: true }));
    expect(state.rerunChecks).toHaveBeenCalledWith({
      environmentId: "environment",
      input: expect.objectContaining({ check: "Unit tests", url: failedUrl }),
    });
    expect(onRefreshChecks).toHaveBeenCalledTimes(1);

    await userEvent.click(allowed.getByRole("button", { name: "Re-run failed" }));
    expect(state.rerunChecks).toHaveBeenLastCalledWith({
      environmentId: "environment",
      input: expect.not.objectContaining({ check: expect.anything() }),
    });
  }

  {
    await using noWritePerm = await render({
      ...baseFailing,
      url: "https://github.com/owner/repo/pull/302",
      viewerPermissions: { ...baseFailing.viewerPermissions, rerunChecks: false },
    });
    expect(noWritePerm.getByRole("button", { name: "Re-run" }).query()).toBeNull();
    expect(noWritePerm.getByRole("button", { name: "Re-run failed" }).query()).toBeNull();
  }

  {
    state.canRerunScope = false;
    await using noScope = await render({
      ...baseFailing,
      url: "https://github.com/owner/repo/pull/303",
    });
    expect(noScope.getByRole("button", { name: "Re-run" }).query()).toBeNull();
    expect(noScope.getByRole("button", { name: "Re-run failed" }).query()).toBeNull();
    state.canRerunScope = true;
  }

  {
    state.serverCapabilities = { pullRequestCheckLogs: false, pullRequestRerunChecks: false };
    await using oldServer = await render({
      ...baseFailing,
      url: "https://github.com/owner/repo/pull/304",
    });
    expect(oldServer.getByRole("button", { name: "Logs" }).query()).toBeNull();
    expect(oldServer.getByRole("button", { name: "Re-run" }).query()).toBeNull();
    expect(oldServer.getByRole("button", { name: "Re-run failed" }).query()).toBeNull();
  }
});
