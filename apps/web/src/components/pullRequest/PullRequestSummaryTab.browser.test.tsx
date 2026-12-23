import {
  resolveLivePullRequestCheck,
  type PullRequestCheckIdentity,
} from "@t3tools/client-runtime/pull-request-checks";
import {
  DEFAULT_CLIENT_SETTINGS,
  SourceControlProviderKind,
  type ClientSettings,
  type ExecutionEnvironmentCapabilities,
  type PullRequestCheck,
  type PullRequestCheckLogsResult,
} from "@t3tools/contracts";
import { EnvironmentId, ProjectId, type PullRequestDetailView } from "@t3tools/contracts";
import { useState } from "react";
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
  state.serverCapabilities = { pullRequestCheckLogs: true, pullRequestRerunChecks: true };
}

import "~/index.css";
import { act, render as renderUi } from "../../../test/render";
import { PullRequestCheckLogsSheet } from "./PullRequestCheckLogsSheet";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import {
  usePullRequestCheckCapabilities,
  usePullRequestRerunChecks,
} from "./usePullRequestRerunChecks";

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

function SummaryWithLogsHarness({
  value,
  options,
}: {
  readonly value: PullRequestDetailView;
  readonly options?: {
    readonly revealUrl?: string;
    readonly activityPending?: boolean;
    readonly onFixFinding?: (finding: unknown) => void;
    readonly onRefreshChecks?: () => void;
  };
}) {
  const environmentId = EnvironmentId.make("environment");
  const { canReadCheckLogs, canRerunChecks } = usePullRequestCheckCapabilities(
    environmentId,
    value,
  );
  const { rerunningKey, rerun } = usePullRequestRerunChecks({ environmentId, reference: value });
  const [selectedScope, setSelectedScope] = useState<{
    readonly pullRequestUrl: string;
    readonly identity: PullRequestCheckIdentity;
    readonly fallback: PullRequestCheck;
  } | null>(null);
  const resolved =
    selectedScope?.pullRequestUrl === value.url
      ? resolveLivePullRequestCheck(value.checks, selectedScope.identity, selectedScope.fallback)
      : null;

  return (
    <>
      <PullRequestSummaryTab
        scrollerRef={() => {}}
        revealUrl={options?.revealUrl}
        environmentId={environmentId}
        threadRef={null}
        reference={value}
        detail={value}
        observedAt={value.observedAt}
        activityPending={options?.activityPending ?? false}
        activityError={null}
        canReadCheckLogs={canReadCheckLogs}
        canRerunChecks={canRerunChecks}
        rerunningCheckKey={rerunningKey}
        onViewCheckLogs={(check) =>
          setSelectedScope({
            pullRequestUrl: value.url,
            identity: { name: check.name, url: check.url },
            fallback: check,
          })
        }
        onRerunChecks={(check, key) => void rerun(check, key)}
        {...(options?.onFixFinding ? { onFixFinding: options.onFixFinding as never } : {})}
        onRefresh={() => {}}
        {...(options?.onRefreshChecks ? { onRefreshChecks: options.onRefreshChecks } : {})}
      />
      {canReadCheckLogs ? (
        <PullRequestCheckLogsSheet
          open={resolved !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSelectedScope(null);
          }}
          environmentId={environmentId}
          reference={value}
          provider={value.provider}
          check={resolved?.check ?? null}
          superseded={resolved?.kind === "superseded"}
          threadRef={null}
          canRerun={canRerunChecks && resolved?.kind === "live"}
          rerunning={rerunningKey !== null}
          onRerun={(check) => void rerun(check)}
          {...(options?.onRefreshChecks ? { onRefreshChecks: options.onRefreshChecks } : {})}
        />
      ) : null}
    </>
  );
}

const tab = (
  value = detail,
  options?: {
    readonly revealUrl?: string;
    readonly activityPending?: boolean;
    readonly onFixFinding?: (finding: unknown) => void;
    readonly onRefreshChecks?: () => void;
  },
) => <SummaryWithLogsHarness value={value} {...(options ? { options } : {})} />;

async function render(
  value = detail,
  options?: {
    readonly revealUrl?: string;
    readonly activityPending?: boolean;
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

it("loads check logs on demand, renders ANSI output, live check updates, refresh errors, and preserves Fix and Details", async () => {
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
  const prDetail: PullRequestDetailView = {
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
  };
  await using screen = await render(prDetail, { onFixFinding });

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

  // A failed refresh while logs are already loaded surfaces its error without hiding retained output.
  state.checkLogsState = {
    ...state.checkLogsState,
    error: "Rate limited while refreshing",
  };
  await screen.rerender(tab(prDetail, { onFixFinding }));
  await expect.element(sheet.getByText("Rate limited while refreshing")).toBeVisible();
  await expect.element(sheet.getByText(/src\/example\.test\.ts/)).toBeVisible();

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
  expect(page.getByRole("dialog").getByRole("button", { name: "Re-run" }).query()).toBeNull();

  // When live PR checks transition the open check from pending to failure, the sheet updates and exposes Re-run.
  const failedBuildDetail: PullRequestDetailView = {
    ...prDetail,
    checks: [
      prDetail.checks[0]!,
      { name: "Build", status: "failure", description: "Exited 1", url: pendingUrl },
    ],
  };
  await screen.rerender(tab(failedBuildDetail, { onFixFinding }));
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Re-run" }))
    .toBeVisible();
  await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "Re-run" }));
  expect(state.rerunChecks).toHaveBeenCalledWith({
    environmentId: "environment",
    input: expect.objectContaining({ check: "Build", url: pendingUrl }),
  });
});

it("shows placeholders, not zero reviewers and comments, until activity loads", async () => {
  setup();
  await using screen = await renderUi(tab(detail, { activityPending: true }));
  expect(screen.container.innerText).toContain("Comments (…)");
  expect(screen.container.innerText).not.toContain("None");

  await screen.rerender(tab(detail));
  expect(screen.container.innerText).toContain("Comments (0)");
  expect(screen.container.innerText).toContain("None");
});
