import { NonNegativeInt, type ForkUpdaterState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { ForkUpdatePill } from "./ForkUpdatePill";

const mocks = vi.hoisted(() => ({
  run: vi.fn<() => Promise<boolean>>(),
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
