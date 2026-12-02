import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { makeThreadFixture } from "../test-fixtures";
import type { Thread } from "../types";
import { CommandPalette } from "./CommandPalette";

const harness = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<Thread>,
  startTurn: vi.fn(async (_value: unknown) => ({ _tag: "Success" as const, value: undefined })),
  confirm: vi.fn(async (_message: string) => true),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => [],
  useVisibleThreadShells: () => harness.threads,
  useDelegatedUnderParent: () => new Set<string>(),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => harness.startTurn,
}));
vi.mock("../localApi", async (original) => ({
  ...(await original<typeof import("../localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: harness.confirm } }),
}));

const working = (id: string, source: Partial<Thread["source"]> = {}): Thread => {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("box-1"),
    id: ThreadId.make(id),
    title: id,
    runtime: {
      status: "running",
      activeRunId: RunId.make(`${id}-run`),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-03-01T00:00:00.000Z",
    },
  });
  return {
    ...thread,
    source: { ...thread.source, status: "running", activityRunStatus: "running", ...source },
  };
};

it("answers where every working chat is from T3's own state, sending nothing", async () => {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, quickPrompt: "/bro where we at" });
  harness.threads = [
    working("deploys", {
      brief: {
        goal: "Ship the deploy fix",
        next: "Wait for #12 checks",
        updatedAt: "2026-03-01T00:00:00.000Z",
      },
    }),
    working("flaky-tests"),
    makeThreadFixture({ environmentId: EnvironmentId.make("box-1"), id: ThreadId.make("idle") }),
  ];
  await using _screen = await render(
    <CommandPalette>
      <div />
    </CommandPalette>,
  );

  openCommandPalette({ query: "Status of working chats" });
  await page.getByRole("option", { name: /Status of working chats/ }).click();

  await expect.element(page.getByText("Next: Wait for #12 checks")).toBeVisible();
  await expect.element(page.getByText("flaky-tests", { exact: true })).toBeVisible();
  await expect.element(page.getByText("idle", { exact: true })).not.toBeInTheDocument();
  // The agents' own words stay one row away.
  await expect.element(page.getByText("Send quick prompt anyway")).toBeVisible();
  expect(harness.startTurn).not.toHaveBeenCalled();
  expect(harness.confirm).not.toHaveBeenCalled();
});
