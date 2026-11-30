import {
  AuthAccessReadScope,
  EnvironmentId,
  ProjectId,
  type IssueListState,
  type PullRequestListInput,
  type UsageSummaryInput,
} from "@t3tools/contracts";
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

const fixtureHost = {
  environmentId: tvTestId,
  entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget", label: "Living room host" } },
  connection: { phase: "connected", error: null },
  label: "Living room host",
  serverConfig: {
    environment: { capabilities: { issues: true, pullRequests: true } },
    providers: [tvTestProvider],
  },
} as const;

vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online",
    environments: [fixtureHost],
  }),
  useEnvironmentProviders: () => new Map([[tvTestId, [tvTestProvider]]]),
  useEnvironment: () => fixtureHost,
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
  useProjects: () => tvTestProjects,
  useQuietThreadShells: () => tvTestProjects.map((_, index) => tvTestThread(index)),
  useEnvironmentThreadRefs: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useServerConfigs: () => new Map(),
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScope: (_id: unknown, scope: string) =>
    scope === AuthAccessReadScope && hostAccess.canRead,
  readEnvironmentScope: () => false,
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("~/state/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/auth")>();
  return {
    ...original,
    authEnvironment: { ...original.authEnvironment, accessChanges: hostAccess.query },
  };
});
vi.mock("~/hooks/usePullRequestLinking", () => ({
  usePullRequestLinking: () => ({ mode: "single" }),
}));
vi.mock("~/components/pullRequest/usePullRequestDetail", () => ({
  pullRequestPanelReference: (row: { repository: string; number: number }) => ({
    repository: row.repository,
    number: row.number,
  }),
  usePullRequestDetail: () => ({
    detail: {
      state: "open",
      isDraft: false,
      mergeCapabilities: { squash: true },
      viewerPermissions: { comment: false, verdicts: [], actions: [] },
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
    detailQuery: { isPending: false, refresh: () => {} },
    activityQuery: { isPending: false, refresh: () => {} },
    canWriteSourceControl: false,
  }),
}));
vi.mock("~/state/pullRequests", async () => {
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  return {
    usePullRequestHostList: ([target]: readonly { input: PullRequestListInput }[]) => {
      const row = (number: number, title: string) => ({
        environmentId: EnvironmentId.make("tv-test"),
        projectId: ProjectId.make("project"),
        repository: "example/tv",
        number,
        title,
        url: `https://example.com/pull/${number}`,
        headBranch: "feat/mate-tv-remote",
        baseBranch: "main",
        state: "open",
        isDraft: number === 2,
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
      return {
        data: { entries, errors: [] },
        isPending: false,
        retry: () => {},
        refresh: () => {},
      };
    },
    pullRequestEnvironment: {
      comment: { permissionAtom: () => denied },
      submitReview: { permissionAtom: () => denied },
      runAction: { permissionAtom: () => denied },
      diff: () => "pr-diff",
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
  useEnvironmentQuery: (input: unknown) => ({
    data:
      input === "pr-diff"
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
    isPending: input === "auth-access",
    refresh: () => {},
  }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({}),
  useVcsPullAction: () => ({}),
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
