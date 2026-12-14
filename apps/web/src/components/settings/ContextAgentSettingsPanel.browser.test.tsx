import {
  type ContextAgentAccounts,
  ContextAgentAccountsUpdate,
  type ContextAgentAppSettings,
  ContextAgentAppSettingsCommand,
  ContextAgentAppSettingsError,
  ContextAgentAppSettingsUpdate,
  ContextAgentEmbeddingRunner,
  type ContextAgentGoalSettings,
  ContextAgentImportWatch,
  ContextAgentImprovementReading,
  ContextAgentImprovements,
  ContextAgentImprovementScanCommand,
  ContextAgentImprovementScanState,
  ContextAgentKagiSettings,
  ContextAgentModelDownload,
  ContextAgentWebGpuCheck,
  EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  scopes: new Set<string>(),
  appSettings: null as ContextAgentAppSettingsUpdate | null,
  accounts: null as ContextAgentAccountsUpdate | null,
  improvements: null as ContextAgentImprovements | null,
  projects: [] as ReadonlyArray<{
    readonly id: string;
    readonly environmentId: string;
    readonly cwd: string;
    readonly workspaceRoot: string;
  }>,
  refresh: vi.fn(),
  providers: [] as ReadonlyArray<{ readonly instanceId: string; readonly driver: string }>,
  command: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
  newThread: vi.fn(),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: ((_id: unknown, scope: string) => state.scopes.has(scope)) as never,
}));
vi.mock(import("../../state/contextAgentSettings"), () => ({
  contextAgentSettingsEnvironment: {
    appSettings: () => "appSettings",
    accounts: () => "accounts",
    appSettingsCommand: "appSettingsCommand",
    improvements: () => "improvements",
    improvementScan: "improvementScan",
  } as never,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) => {
    const data =
      atom === "appSettings"
        ? state.appSettings
        : atom === "accounts"
          ? state.accounts
          : atom === "improvements"
            ? state.improvements
            : null;
    return {
      data,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: data !== null,
      dataUpdatedAt: 0,
      refresh: state.refresh,
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.command) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() => new Map([["local", state.providers]])) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => state.projects) as never,
}));
vi.mock(import("../../hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: () => ({ dialogs: { confirm: state.confirm } }) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import {
  ContextAgentGoalsPage,
  ContextAgentImprovementsPage,
  ContextAgentMemoryPage,
  ContextAgentSettingsPanel,
  ContextAgentToolsPage,
} from "./ContextAgentSettingsPanel";

const environmentId = EnvironmentId.make("local");
const instanceId = ProviderInstanceId.make("contextAgent");

const accounts: ContextAgentAccounts = {
  subscriptions: [
    {
      provider: "openai",
      accounts: [
        { id: "p1", label: "ChatGPT 1", selected: true },
        { id: "p2", label: "Work", selected: false },
      ],
    },
  ],
  endpoints: [
    {
      id: "e1",
      label: "Lab",
      baseUrl: "http://localhost:8080/v1",
      hasApiKey: true,
      selected: true,
      models: [],
    },
  ],
  defaultModel: null,
  defaultModelChoices: [
    {
      provider: "openai",
      endpointId: null,
      model: "gpt-5.5",
      displayName: "GPT-5.5",
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      provider: "openai-compatible",
      endpointId: "e1",
      model: "glm",
      displayName: "glm",
      reasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "high",
    },
  ],
};

const goals: ContextAgentGoalSettings = {
  concurrency: 2,
  effectiveConcurrency: 2,
  concurrencyLimit: 32,
  projectOrder: [
    { id: "web", name: "web", root: "/Users/me/work/web" },
    { id: "api", name: "api", root: "/Users/me/work/api" },
    { id: "docs", name: "docs", root: "/Users/me/work/docs" },
  ],
  roleModels: {
    planner: {
      provider: "openai-compatible",
      account: "e1",
      model: "glm",
      reasoningEffort: "high",
    },
    executor: null,
    verifier: {
      provider: "anthropic",
      account: "c1",
      model: "claude-fable-5-2",
      reasoningEffort: "medium",
    },
  },
  skillRouterModel: {
    provider: "openai",
    account: null,
    model: "gpt-5.5",
    reasoningEffort: "medium",
  },
  improvementModel: null,
};

const others: Omit<ContextAgentAppSettings, "goals"> = {
  conversation: { summaryStartPercent: 25 },
  recall: {
    crossProjectRecall: true,
    projects: [
      { id: "p-web", name: "web", root: "/work/web", foundByOtherProjects: false },
      { id: "p-api", name: "api", root: "/work/api", foundByOtherProjects: true },
    ],
  },
  embedding: {
    mode: "auto",
    runner: ContextAgentEmbeddingRunner.cases.Local.make({ mode: "gpu", device: "cpu" }),
    nextMode: "cpu",
    webGpu: ContextAgentWebGpuCheck.cases.Unavailable.make({
      checkedAt: "2026-11-12T10:53:25.370Z",
      failure: "noDevice",
    }),
    unindexed: 0,
    repair: {
      status: "completed",
      repairedEdges: 0,
      suppressedEdges: 0,
      retiredTopics: 0,
      error: null,
    },
  },
  modelDownloads: [
    ContextAgentModelDownload.cases.Downloading.make({
      purpose: "rerank",
      model: "rerank-model",
      loadedBytes: 0,
      totalBytes: 0,
      secondsLeft: null,
    }),
    ContextAgentModelDownload.cases.Failed.make({ purpose: "gpuCheck", model: "gpu-model" }),
  ],
  interpretation: { failed: 3 },
  imports: {
    watching: true,
    interpret: false,
    sources: [
      {
        source: "claudeCode",
        root: "/Users/me/.claude/projects",
        transcripts: 10,
        migrated: 9,
        nodes: 12000,
        failed: 1,
      },
    ],
    unplaced: [{ folder: "/Users/me/gone", reason: "missing", transcripts: 2 }],
    failures: [
      {
        source: "codex",
        path: "/Users/me/.codex/a.jsonl",
        reasons: ["permissionDenied", "badFormat"],
      },
    ],
    unindexed: 0,
    activity: null,
    watch: ContextAgentImportWatch.cases.Exhausted.make({ error: "WatchFailed" }),
  },
  kagi: ContextAgentKagiSettings.cases.KeyRegistered.make({ enabled: false }),
  image: { enabled: true, claudeConsent: "ask" },
};

const sent = (index = 0) => state.command.mock.calls[index]?.[0]?.input.command;

const panel = (page: ReactNode) => (
  <ContextAgentSettingsPanel environmentId={environmentId} instanceId={instanceId}>
    {page}
  </ContextAgentSettingsPanel>
);

function setup() {
  state.scopes = new Set(["providers:manage"]);
  state.appSettings = ContextAgentAppSettingsUpdate.cases.Available.make({
    settings: { goals, ...others },
  });
  state.accounts = ContextAgentAccountsUpdate.cases.Available.make({ accounts });
  state.improvements = ContextAgentImprovements.cases.Read.make({
    state: ContextAgentImprovementScanState.cases.Idle.make({}),
    scan: null,
  });
  state.projects = [
    {
      id: "p-web",
      environmentId: "local",
      cwd: "/Users/me/work/web",
      workspaceRoot: "/Users/me/work/web",
    },
  ];
  state.refresh.mockReset();
  state.providers = [{ instanceId: "contextAgent", driver: "contextAgent" }];
  state.command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.toast.mockReset();
  state.confirm.mockReset().mockResolvedValue(true);
  state.newThread.mockReset().mockResolvedValue(null);
}

const withKagi = (kagi: ContextAgentKagiSettings): ContextAgentAppSettingsUpdate =>
  ContextAgentAppSettingsUpdate.cases.Available.make({ settings: { goals, ...others, kagi } });

describe("ContextAgentSettingsPanel", () => {
  it("saves how many cards run at once, or goes back to the device's default", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentGoalsPage />));
    const count = screen.getByRole("spinbutton", { name: "Cards at once" });
    await expect.element(count).toHaveValue(2);
    await expect.element(screen.getByText("Now 2.")).toBeVisible();
    const save = screen.getByRole("button", { name: "Save" });
    // The number already set saves nothing.
    await expect.element(save).toBeDisabled();
    await count.fill("40");
    await expect.element(save).toBeDisabled();
    await count.fill("4");
    await save.click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetConcurrency.make({ concurrency: 4 }),
    );
    await screen.getByRole("button", { name: "Use default" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetConcurrency.make({ concurrency: null }),
    );
  });

  it("moves a project up or down the order Goals run in", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentGoalsPage />));
    await expect.element(screen.getByRole("button", { name: "Move web up" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Move docs down" })).toBeDisabled();
    await screen.getByRole("button", { name: "Move api up" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.MoveProject.make({ projectId: "api", before: "web" }),
    );
    await screen.getByRole("button", { name: "Move api down" }).click();
    // Moving down the second to last project puts it last.
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.MoveProject.make({ projectId: "api", before: null }),
    );
  });

  it("chooses each role's model, account and effort, and sends nothing for the one set", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentGoalsPage />));
    await expect
      .element(screen.getByRole("combobox", { name: "Verifier model", exact: true }))
      .toHaveTextContent("claude-fable-5-2 · Claude (not available now)");

    const planner = screen.getByRole("combobox", { name: "Planner model", exact: true });
    await expect.element(planner).toHaveTextContent("glm · Lab");
    await planner.click();
    await browserPage.getByRole("option", { name: "glm · Lab" }).click();
    expect(state.command).not.toHaveBeenCalled();
    await screen.getByRole("combobox", { name: "Planner model's reasoning effort" }).click();
    await browserPage.getByRole("option", { name: "low" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetRoleModel.make({
        role: "planner",
        selection: {
          provider: "openai-compatible",
          account: "e1",
          model: "glm",
          reasoningEffort: "low",
        },
      }),
    );

    await screen.getByRole("combobox", { name: "Executor model", exact: true }).click();
    await browserPage.getByRole("option", { name: "GPT-5.5 · ChatGPT" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetRoleModel.make({
        role: "executor",
        selection: {
          provider: "openai",
          account: null,
          model: "gpt-5.5",
          reasoningEffort: "medium",
        },
      }),
    );
    await userEvent.keyboard("{Escape}");
  });

  it("chooses the skill picker's account, or turns the picker off", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentToolsPage />));
    await screen.getByRole("combobox", { name: "Skill picker model's account" }).click();
    await browserPage.getByRole("option", { name: "Work" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetSkillRouterModel.make({
        selection: {
          provider: "openai",
          account: "p2",
          model: "gpt-5.5",
          reasoningEffort: "medium",
        },
      }),
    );
    await screen.getByRole("combobox", { name: "Skill picker model", exact: true }).click();
    await browserPage.getByRole("option", { name: "Off" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetSkillRouterModel.make({ selection: null }),
    );
    await userEvent.keyboard("{Escape}");
  });

  it("changes when summaries start and where memory search looks", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentMemoryPage />));
    const percent = screen.getByRole("spinbutton", {
      name: "Summary start, in percent of the context",
    });
    await expect.element(percent).toHaveValue(25);
    await percent.fill("60");
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await percent.fill("30");
    await screen.getByRole("button", { name: "Save" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetSummaryStart.make({ percent: 30 }),
    );
    await screen.getByRole("switch", { name: "Search other projects' memory" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetCrossProjectRecall.make({ enabled: false }),
    );
    const web = screen.getByRole("switch", { name: "Let other projects find web's memory" });
    await expect.element(web).not.toBeChecked();
    await expect
      .element(screen.getByRole("switch", { name: "Let other projects find api's memory" }))
      .toBeChecked();
    await web.click();
    expect(sent(2)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetProjectFoundByOthers.make({
        projectId: "p-web",
        found: true,
      }),
    );
  });

  it("chooses where embedding runs, checks WebGPU and retries what failed", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentMemoryPage />));
    await expect.element(screen.getByText(/GPU mode, running on the CPU/)).toBeVisible();
    await expect
      .element(screen.getByText(/After the app restarts it runs in CPU mode/))
      .toBeVisible();
    await expect.element(screen.getByText(/No WebGPU device was found\./)).toBeVisible();
    await expect.element(screen.getByText("Finding the download size")).toBeVisible();

    await screen.getByRole("combobox", { name: "Embedding runs on" }).click();
    await browserPage.getByRole("option", { name: "CPU" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetEmbeddingMode.make({ mode: "cpu" }),
    );
    await screen.getByRole("button", { name: "Check again" }).click();
    expect(sent(1)).toEqual(ContextAgentAppSettingsCommand.cases.CheckWebGpu.make({}));
    // The failed download comes before the statements not interpreted.
    await screen.getByRole("button", { name: "Try again" }).nth(0).click();
    expect(sent(2)).toEqual(
      ContextAgentAppSettingsCommand.cases.RetryModelDownload.make({ purpose: "gpuCheck" }),
    );
    await expect.element(screen.getByText("3 statements not interpreted")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).nth(1).click();
    expect(sent(3)).toEqual(ContextAgentAppSettingsCommand.cases.RetryInterpretation.make({}));
  });

  it("imports conversations, restarts a stalled watch and lists what was not imported", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentMemoryPage />));
    await expect.element(screen.getByText(/Stopped retrying after the same failure/)).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Found 10 conversations on this computer. Read 9 into 12,000 memory nodes. 1 could not be read.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByText(/2 conversations\. The folder is gone\./)).toBeVisible();
    await expect
      .element(
        screen.getByText(
          /There is no permission to read the file\. The conversation's format could not be read\./,
        ),
      )
      .toBeVisible();

    await screen.getByRole("button", { name: "Import now" }).click();
    expect(sent()).toEqual(ContextAgentAppSettingsCommand.cases.RunImport.make({}));
    await screen.getByRole("button", { name: "Restart" }).click();
    expect(sent(1)).toEqual(ContextAgentAppSettingsCommand.cases.RestartImportWatch.make({}));
    await screen.getByRole("switch", { name: "Keep importing" }).click();
    expect(sent(2)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetImportWatch.make({ enabled: false }),
    );
    await screen.getByRole("switch", { name: "Interpret imported statements" }).click();
    expect(sent(3)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetImportInterpret.make({ interpret: true }),
    );
  });

  it("saves a Kagi key without showing it, and turns search on only once a key is saved", async () => {
    setup();
    state.appSettings = withKagi(ContextAgentKagiSettings.cases.NoKey.make({}));
    await using screen = await render(panel(<ContextAgentToolsPage />));
    await expect
      .element(screen.getByText("Register an API key below to turn it on."))
      .toBeVisible();
    await expect.element(screen.getByRole("switch", { name: "Kagi web search" })).toBeDisabled();
    const key = screen.getByLabelText("Kagi API key");
    await expect.element(key).toHaveAttribute("type", "password");
    const save = screen.getByRole("button", { name: "Save" });
    await expect.element(save).toBeDisabled();
    await key.fill("  kagi-key  ");
    await save.click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.RegisterKagiKey.make({ key: "kagi-key" }),
    );
    await expect.element(key).toHaveValue("");
  });

  it("turns Kagi on and removes its key only when confirmed", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentToolsPage />));
    await expect
      .element(
        screen.getByText("Saved in the context-agent app's keychain. It is not shown again."),
      )
      .toBeVisible();
    await screen.getByRole("switch", { name: "Kagi web search" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetKagiEnabled.make({ enabled: true }),
    );
    state.confirm.mockResolvedValueOnce(false);
    await screen.getByRole("button", { name: "Remove key" }).click();
    expect(state.confirm).toHaveBeenCalledTimes(1);
    expect(state.command).toHaveBeenCalledTimes(1);
    await screen.getByRole("button", { name: "Remove key" }).click();
    expect(sent(1)).toEqual(ContextAgentAppSettingsCommand.cases.RemoveKagiKey.make({}));
  });

  it("says when the app cannot read the keychain, and still takes a key", async () => {
    setup();
    state.appSettings = withKagi(ContextAgentKagiSettings.cases.KeychainUnavailable.make({}));
    await using screen = await render(panel(<ContextAgentToolsPage />));
    await expect.element(screen.getByText(/could not read this computer's keychain/)).toBeVisible();
    await expect.element(screen.getByRole("switch", { name: "Kagi web search" })).toBeDisabled();
    await expect.element(screen.getByLabelText("Kagi API key")).toBeEnabled();
  });

  it("turns image generation off, and chooses whether Claude conversations make images", async () => {
    setup();
    await using screen = await render(panel(<ContextAgentToolsPage />));
    const claude = screen.getByRole("combobox", { name: "Images in Claude conversations" });
    await expect.element(claude).toHaveTextContent("Ask each time");
    await claude.click();
    await browserPage.getByRole("option", { name: "Always allow" }).click();
    expect(sent()).toEqual(
      ContextAgentAppSettingsCommand.cases.SetClaudeImageConsent.make({ consent: "always" }),
    );
    await screen.getByRole("switch", { name: "Use image generation" }).click();
    expect(sent(1)).toEqual(
      ContextAgentAppSettingsCommand.cases.SetImageGeneration.make({ enabled: false }),
    );
  });

  it("keeps the Claude choice until image generation is on", async () => {
    setup();
    state.appSettings = ContextAgentAppSettingsUpdate.cases.Available.make({
      settings: { goals, ...others, image: { enabled: false, claudeConsent: "disabled" } },
    });
    await using screen = await render(panel(<ContextAgentToolsPage />));
    await expect.element(screen.getByText("Turn image generation on first.")).toBeVisible();
    await expect
      .element(screen.getByRole("combobox", { name: "Images in Claude conversations" }))
      .toBeDisabled();
  });

  it("lists the last scan's work specifications and starts a scan again", async () => {
    setup();
    state.improvements = ContextAgentImprovements.cases.Read.make({
      state: ContextAgentImprovementScanState.cases.Idle.make({}),
      scan: {
        generatedAt: "2026-12-06T09:00:00.000Z",
        reports: [
          {
            repository: "/Users/me/work/web",
            file: "/Users/me/.context-agent/improvements/web.md",
            markdown: "# web improvements",
            items: [
              {
                id: "correction-1",
                source: "correction",
                title: "Tests run too widely",
                count: 3,
                reading: ContextAgentImprovementReading.cases.Interpreted.make({
                  rule: "Run only the tests of the files you changed.",
                  change: "Add a script for one file's tests.",
                  acceptance: "The script runs one file's tests.",
                }),
              },
              {
                id: "tool-1",
                source: "toolFailure",
                title: "pnpm test kept failing",
                count: 1,
                reading: ContextAgentImprovementReading.cases.NotInterpreted.make({}),
              },
            ],
          },
          {
            repository: "/Users/me/work/docs",
            file: "/Users/me/.context-agent/improvements/docs.md",
            markdown: "# docs improvements",
            items: [],
          },
        ],
      },
    });
    await using screen = await render(panel(<ContextAgentImprovementsPage />));
    await expect.element(screen.getByText(/These are the results of the scan at/)).toBeVisible();
    await expect.element(screen.getByText("2 items")).toBeVisible();
    await expect.element(screen.getByText("Repeated correction")).toBeVisible();
    await expect.element(screen.getByText("3 times")).toBeVisible();
    await expect
      .element(screen.getByText("Guidance: Run only the tests of the files you changed."))
      .toBeVisible();
    await screen.getByRole("button", { name: "Start as Goal" }).click();
    expect(state.newThread).toHaveBeenCalledWith(
      { environmentId: "local", projectId: "p-web" },
      {
        prompt:
          "/goal Add a script for one file's tests.\n\nOutcome: The script runs one file's tests.",
      },
    );
    await expect.element(screen.getByText(/The model could not read this item/)).toBeVisible();
    await expect
      .element(screen.getByText("No correction or failure repeated, so there is nothing to fix."))
      .toBeVisible();
    await expect.element(screen.getByText("# web improvements")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Show the work specification" }).nth(0).click();
    await expect.element(screen.getByText("# web improvements")).toBeVisible();

    await screen.getByRole("button", { name: "Find again" }).click();
    expect(sent()).toEqual(ContextAgentImprovementScanCommand.cases.Start.make({}));
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("follows a running scan, stops it, and says why a scan or a read failed", async () => {
    setup();
    state.improvements = ContextAgentImprovements.cases.Read.make({
      state: ContextAgentImprovementScanState.cases.Running.make({
        startedAt: "2026-12-07T09:00:00.000Z",
        repositories: { done: 1, total: 2 },
        items: { done: 3, total: 5 },
      }),
      scan: null,
    });
    {
      await using screen = await render(panel(<ContextAgentImprovementsPage />));
      await expect
        .element(
          screen.getByText(
            "Scanning: 1 of 2 repositories, 3 of 5 items read. No scan has run yet.",
          ),
        )
        .toBeVisible();
      await screen.getByRole("button", { name: "Stop" }).click();
      expect(sent()).toEqual(ContextAgentImprovementScanCommand.cases.Stop.make({}));
    }
    state.improvements = ContextAgentImprovements.cases.Read.make({
      state: ContextAgentImprovementScanState.cases.Stopped.make({
        at: "2026-12-07T09:00:30.000Z",
      }),
      scan: null,
    });
    {
      // With no earlier result there is none to keep.
      await using screen = await render(panel(<ContextAgentImprovementsPage />));
      await expect
        .element(screen.getByText("The scan was stopped. No scan has run yet."))
        .toBeVisible();
    }
    state.improvements = ContextAgentImprovements.cases.Read.make({
      state: ContextAgentImprovementScanState.cases.Failed.make({
        failure: "modelUnavailable",
        at: "2026-12-07T09:01:00.000Z",
      }),
      scan: null,
    });
    {
      await using screen = await render(panel(<ContextAgentImprovementsPage />));
      await expect.element(screen.getByText(/No model can read the items/)).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Find improvements" })).toBeEnabled();
    }
    state.improvements = ContextAgentImprovements.cases.Unreadable.make({ failure: "storage" });
    await using screen = await render(panel(<ContextAgentImprovementsPage />));
    await expect
      .element(screen.getByText("The context-agent app could not read the projects' history."))
      .toBeVisible();
  });

  it("says what the app answered when it refuses a change", async () => {
    setup();
    state.command.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ContextAgentAppSettingsError({
            reason: "refused",
            message: "The context-agent app no longer has this project.",
          }),
        ),
      ),
    );
    await using screen = await render(panel(<ContextAgentGoalsPage />));
    await screen.getByRole("button", { name: "Move docs up" }).click();
    expect(state.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Could not move the project",
        description: "The context-agent app no longer has this project.",
      }),
    );
  });

  it("says when the app does not answer, and when the connection may not manage providers", async () => {
    setup();
    state.appSettings = ContextAgentAppSettingsUpdate.cases.Unreachable.make({});
    {
      await using screen = await render(panel(<ContextAgentGoalsPage />));
      await expect
        .element(
          screen.getByText(/The context-agent app did not answer\. Check that it is running/),
        )
        .toBeVisible();
    }
    state.scopes = new Set();
    await using hidden = await render(panel(<ContextAgentGoalsPage />));
    await expect.element(hidden.getByText(/lacks permission to manage providers/)).toBeVisible();
    await expect.element(hidden.getByText("Goals")).not.toBeInTheDocument();
  });
});
