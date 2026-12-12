import "~/index.css";

import { DEFAULT_SERVER_SETTINGS, NonNegativeInt, type ForkUpdaterState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render as renderComponent } from "../../../test/render";
import { ForkUpdatePill } from "./ForkUpdatePill";

const mocks = vi.hoisted(() => ({
  run: vi.fn<() => Promise<boolean>>(),
  startTurn: vi.fn().mockRejectedValue(new Error("Test boundary: review not launched")),
  restart: vi.fn(),
  cancelFork: vi.fn(),
  cancelProvider: vi.fn(),
  offerProvider: true,
  activeProvider: false,
  canCancel: true,
}));
vi.mock("../../state/primaryEnvironment", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/primaryEnvironment")>()),
  primaryEnvironmentIdAtom: (await import("effect/reactivity")).Atom.make("local"),
}));
vi.mock("../../state/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../state/server")>();
  const allowed = (await import("effect/reactivity")).Atom.make(true);
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      restartForkUpdate: Object.assign(mocks.restart, { permissionAtom: () => allowed }),
      cancelForkUpdate: Object.assign(mocks.cancelFork, { permissionAtom: () => allowed }),
      updateProvider: mocks.cancelProvider,
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./useUpdateEverything", () => ({
  useUpdateEverything: () => ({
    machines: [
      {
        environmentId: "local",
        label: "This Mac",
        hostedByThisApp: true,
        serverConfig: {
          environment: { capabilities: { providerUpdateCancellation: mocks.canCancel } },
        },
      },
    ],
    providerMachines: mocks.offerProvider
      ? [
          {
            environmentId: "local",
            candidates: [
              {
                instanceId: "codex",
                driver: "codex",
                versionAdvisory: { currentVersion: "1", latestVersion: "2" },
              },
            ],
          },
        ]
      : [],
    activeProviderTargets: mocks.activeProvider
      ? [{ environmentId: "local", driver: "codex", instanceId: "codex" }]
      : [],
    servers: [],
    summary: "Update providers",
    run: mocks.run,
  }),
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => mocks.startTurn,
}));
vi.mock("../../state/entities", async (orig) => ({
  ...(await orig<typeof import("../../state/entities")>()),
  readProjects: () => [
    {
      environmentId: "local",
      id: "forkProject",
      workspaceRoot: "/repo",
      defaultModelSelection: { instanceId: "codex", model: "project-model" },
    },
  ],
}));
vi.mock("../../state/environments", async (orig) => ({
  ...(await orig<typeof import("../../state/environments")>()),
  readEnvironment: () => ({ serverConfig: { settings: DEFAULT_SERVER_SETTINGS, providers: [] } }),
}));
const state: ForkUpdaterState = {
  phase: "idle",
  enabled: true,
  aheadCount: NonNegativeInt.make(1),
  upstreamCount: NonNegativeInt.make(0),
  error: null,
  progress: null,
  branch: null,
  runningSha: null,
  headSha: null,
};
function render(ui: Parameters<typeof renderComponent>[0]) {
  const container = document.createElement("ul");
  container.style.cssText =
    "position:fixed;bottom:12px;left:8px;width:256px;display:flex;align-items:center";
  return renderComponent(ui, { container });
}
function resetMocks() {
  vi.clearAllMocks();
  mocks.offerProvider = true;
  mocks.activeProvider = false;
  mocks.canCancel = true;
}

it("keeps the provider-only pill busy after its row disappears, and cancels without opening the menu", async () => {
  resetMocks();
  const pending = Promise.withResolvers<boolean>();
  mocks.run.mockReturnValue(pending.promise);
  await using screen = await render(<ForkUpdatePill state={state} />);
  await screen.getByRole("button", { name: "Update providers" }).click();
  const pill = screen.getByRole("button", {
    name: "Cancel pending updates. Running installers will finish.",
  });
  await page.getByRole("button", { name: "Update", exact: true }).click();
  mocks.offerProvider = false;
  await screen.rerender(<ForkUpdatePill state={state} />);
  await expect.element(pill).toHaveAttribute("aria-busy", "true");
  await pill.click();
  expect(mocks.cancelProvider).toHaveBeenCalledWith({
    environmentId: "local",
    input: { provider: "codex", instanceId: "codex", cancel: true },
  });
  await expect
    .element(page.getByRole("button", { name: "Update", exact: true }))
    .not.toBeInTheDocument();
  await act(() => pending.resolve(false));
  await expect.element(pill).not.toBeInTheDocument();
});

it.each(["cancel click", "unsuccessful provider", "successful provider"])(
  "gates a queued fork rebuild after %s",
  async (outcome) => {
    resetMocks();
    const pending = Promise.withResolvers<boolean>();
    mocks.run.mockReturnValue(pending.promise);
    await using screen = await render(<ForkUpdatePill state={{ ...state, phase: "ready" }} />);
    const pill = screen.getByRole("button");
    await pill.click();
    await page.getByRole("button", { name: "Update", exact: true }).click();
    if (outcome === "cancel click") await pill.click();
    await act(() => pending.resolve(outcome !== "unsuccessful provider"));
    expect(mocks.restart).toHaveBeenCalledTimes(outcome === "successful provider" ? 1 : 0);
  },
);

it("uses the displayed fork run ID and does not cancel after the install cutoff", async () => {
  resetMocks();
  const progress = {
    stage: "build",
    stageIndex: NonNegativeInt.make(1),
    stageCount: NonNegativeInt.make(6),
    fraction: 0.2,
  } as const;
  await using screen = await render(
    <ForkUpdatePill
      state={{
        ...state,
        phase: "rebuilding",
        progress: { ...progress, cancellableRunId: "run-123" },
      }}
    />,
  );
  const pill = screen.getByRole("button");
  await pill.click();
  expect(mocks.cancelFork).toHaveBeenCalledWith({
    environmentId: "local",
    input: { runId: "run-123" },
  });
  await screen.rerender(
    <ForkUpdatePill
      state={{ ...state, phase: "rebuilding", progress: { ...progress, stage: "install" } }}
    />,
  );
  await expect.element(pill).toBeDisabled();
});

it("shows provider activity from another client without sending cancel to an old server", async () => {
  resetMocks();
  mocks.offerProvider = false;
  mocks.activeProvider = true;
  mocks.canCancel = false;
  await using screen = await render(<ForkUpdatePill state={state} />);
  const pill = screen.getByRole("button");
  await expect.element(pill).toHaveAttribute("aria-busy", "true");
  await expect.element(pill).toBeDisabled();
});

const staged = {
  runId: "stage-42",
  candidate: "c".repeat(64),
  status: "preparing",
  stage: "rebase",
  startedAt: NonNegativeInt.make(1_800_000_000),
  stageStartedAt: NonNegativeInt.make(1_800_000_014),
  branch: "fork/goal-watchdog",
  completed: NonNegativeInt.make(3),
  total: NonNegativeInt.make(8),
  logPath: "/logs/run.log",
  logTail: "[prepare] Fetched upstream revision a123.",
} as const;

it("keeps provider controls while preparing, shows recorded progress and log, and reloads the displayed run directly", async () => {
  resetMocks();
  mocks.restart.mockResolvedValue({ _tag: "Success" });
  await using screen = await render(<ForkUpdatePill state={{ ...state, staged }} />);
  await expect.element(screen.getByRole("button", { name: "Update providers" })).toBeVisible();
  await screen.getByRole("button", { name: "Preparing update…" }).click();
  await expect.element(page.getByText("(3/8)")).toBeVisible();
  await expect.element(page.getByRole("progressbar", { name: "Stage 2 of 5" })).toBeVisible();
  await page.getByRole("button", { name: "View log" }).click();
  await expect.element(page.getByText(staged.logTail)).toBeVisible();
  await page.getByRole("button", { name: "Back" }).click();
  await screen.rerender(
    <ForkUpdatePill
      state={{ ...state, staged: { ...staged, status: "ready", stage: "verify" } }}
    />,
  );
  await screen.getByRole("button", { name: "Reload" }).click();
  expect(mocks.restart).toHaveBeenCalledExactlyOnceWith({
    environmentId: "local",
    input: { runId: staged.runId, stagedAction: "install" },
  });
  await screen.rerender(
    <ForkUpdatePill state={{ ...state, staged: { ...staged, status: "installed" } }} />,
  );
  await expect.element(screen.getByRole("button", { name: "Reload" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Update providers" })).toBeVisible();
});

it.each(["upstream", "fork"] as const)(
  "reviews the %s conflict on recorded SHAs, then retries the displayed run",
  async (kind) => {
    resetMocks();
    mocks.restart.mockResolvedValue({ _tag: "Success" });
    const conflict = {
      kind,
      baseSha: "a".repeat(40),
      incomingSha: "b".repeat(40),
      paths: ["src/feature.ts"],
    };
    await using screen = await render(
      <ForkUpdatePill
        state={{
          ...state,
          repoDir: "/repo",
          staged: {
            ...staged,
            stage: kind === "upstream" ? "rebase" : "assemble",
            status: "conflict",
            conflict,
          },
        }}
      />,
    );
    await screen.getByRole("button", { name: `Review ${kind} conflict` }).click();
    await page.getByRole("button", { name: "Review conflict", exact: true }).click();
    expect(mocks.startTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "local",
        input: expect.objectContaining({
          interactionMode: "default",
          bootstrap: expect.objectContaining({
            createThread: expect.objectContaining({
              projectId: "forkProject",
              modelSelection: { instanceId: "codex", model: "project-model" },
            }),
            prepareWorktree: expect.objectContaining({
              baseBranch: kind === "upstream" ? conflict.incomingSha : conflict.baseSha,
              startFromOrigin: false,
            }),
          }),
          message: expect.objectContaining({ text: expect.stringContaining(staged.logPath) }),
        }),
      }),
    );
    const prompt = mocks.startTurn.mock.lastCall?.[0].input.message.text;
    for (const detail of [
      staged.runId,
      staged.branch,
      conflict.baseSha,
      conflict.incomingSha,
      conflict.paths[0],
    ])
      expect(prompt).toContain(detail);
    await page.getByRole("button", { name: "Retry" }).click();
    expect(mocks.restart).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { runId: staged.runId, stagedAction: "retry" },
    });
  },
);

it("shows a detached install failure and retries installation for the same run", async () => {
  resetMocks();
  mocks.restart.mockResolvedValue({ _tag: "Success" });
  const ready = { ...staged, stage: "verify", status: "ready" } as const;
  await using screen = await render(<ForkUpdatePill state={{ ...state, staged: ready }} />);
  const request = {
    environmentId: "local",
    input: { runId: ready.runId, stagedAction: "install" },
  };
  await screen.getByRole("button", { name: "Reload" }).click();
  expect(mocks.restart).toHaveBeenCalledExactlyOnceWith(request);
  const error = "Installation refused: the running version changed.";
  await screen.rerender(<ForkUpdatePill state={{ ...state, staged: { ...ready, error } }} />);
  await screen.getByRole("button", { name: "Review installation failure" }).click();
  await expect.element(page.getByText(error)).toBeVisible();
  await page.getByRole("button", { name: "View log" }).click();
  await expect.element(page.getByText(staged.logTail)).toBeVisible();
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: "Retry installation" }).click();
  expect(mocks.restart.mock.calls).toEqual([[request], [request]]);
});
