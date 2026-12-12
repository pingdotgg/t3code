import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import { create } from "zustand";
import { NonNegativeInt, type ForkUpdaterState, type ForkUpdaterStaged } from "@t3tools/contracts";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const useProofState = create<ForkUpdaterState>(() => ({
  enabled: true,
  phase: "idle",
  aheadCount: NonNegativeInt.make(0),
  upstreamCount: NonNegativeInt.make(0),
  progress: null,
  branch: null,
  error: null,
  runningSha: null,
  headSha: null,
}));

vi.mock("./sidebar/ForkUpdatePill", async (original) => ({
  ...(await original<typeof import("./sidebar/ForkUpdatePill")>()),
  useForkUpdaterState: () => useProofState(),
}));

async function capture(name: string) {
  await document.fonts.ready;
  await Promise.all(
    document
      .getAnimations()
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})),
  );
  await page.screenshot({ path: `../../test-results/staged/staged-fork-${name}.png` });
}

it("captures the staged updater in the application", async () => {
  const now = 1800000000;
  vi.setSystemTime(now * 1000);
  const run: ForkUpdaterStaged = {
    runId: "proof",
    candidate: "c".repeat(64),
    stage: "fetch",
    status: "preparing",
    startedAt: NonNegativeInt.make(now - 18),
    stageStartedAt: NonNegativeInt.make(now - 2),
    completed: NonNegativeInt.make(3),
    total: NonNegativeInt.make(8),
    branch: "fork/goal-watchdog",
    logPath: "/logs/staged-build.log",
    logTail: "Fetched upstream revision.\nRebasing fork/goal-watchdog.",
  };
  const update = (changes: Partial<ForkUpdaterStaged>) =>
    useProofState.setState({ staged: { ...run, ...changes } });
  update({});
  const thread = threadWithHistory("Review staged build", 1);
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    vi.useRealTimers();
  });
  stack.use(installFakeEnvironment([thread]));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1080, 720);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  root.classList.add("dark");
  stack.defer(() => {
    root.classList.toggle("dark", dark);
  });
  await page.getByRole("button", { name: "Preparing update…" }).click();
  const stages = ["fetch", "rebase", "assemble", "build", "verify"] as const;
  for (const [index, stage] of stages.entries()) {
    update({ stage });
    await expect.element(page.getByText(`Stage ${index + 1} of 5`)).toBeVisible();
    await capture(stage);
  }
  for (const kind of ["upstream", "fork"] as const) {
    update({
      status: "conflict",
      stage: kind === "upstream" ? "rebase" : "assemble",
      conflict: {
        kind,
        baseSha: "a".repeat(40),
        incomingSha: "b".repeat(40),
        paths: ["src/feature.ts"],
      },
    });
    await expect
      .element(
        page.getByText(kind === "upstream" ? "Upstream conflict" : "Fork conflict", {
          exact: true,
        }),
      )
      .toBeVisible();
    await capture(kind);
  }
  update({ status: "failed", stage: "verify" });
  await expect.element(page.getByText("Verification failed", { exact: true })).toBeVisible();
  await capture("failed");
  await page.getByRole("button", { name: "View log" }).click();
  await expect.element(page.getByText(run.logPath)).toBeVisible();
  await capture("log");
  await userEvent.keyboard("{Escape}");
  update({ status: "ready", stage: "verify" });
  await expect.element(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
  await capture("ready");
  update({ status: "installing", stage: "verify" });
  const installing = page.getByRole("button", { name: "Installing and relaunching" });
  await expect.element(installing).toBeDisabled();
  await capture("installing");
  update({
    status: "ready",
    stage: "verify",
    error: "Installation refused: the running version changed.",
  });
  await page.getByRole("button", { name: "Review installation failure" }).click();
  await expect.element(page.getByRole("button", { name: "Retry installation" })).toBeVisible();
  await capture("install-error");
  update({ status: "installed", stage: "verify" });
  await expect.element(installing).not.toBeInTheDocument();
  await capture("installed");
});
