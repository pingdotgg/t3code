import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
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

const working = (environmentId: string, id: string, overrides: Partial<Thread> = {}) =>
  makeThreadFixture({
    environmentId: EnvironmentId.make(environmentId),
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
    ...overrides,
  });

// A turn that ended while its subagents run parks at idle, as the sidebar's Working shelf reads it.
const parked = (id: string) => ({
  ...working("box-1", id).runtime!,
  status: "idle" as const,
  activeRunId: null,
});

it("sends the quick prompt to every working top-level chat on every machine", async () => {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    quickPrompt: "/bro where we at",
    followUpBehavior: "queue",
  });
  harness.threads = [
    working("box-1", "deploys"),
    working("box-2", "flaky-tests", {
      runtime: { ...working("box-2", "x").runtime!, status: "waiting" },
    }),
    makeThreadFixture({ environmentId: EnvironmentId.make("box-1"), id: ThreadId.make("idle") }),
    working("box-1", "child", {
      lineage: {
        rootThreadId: ThreadId.make("deploys"),
        parentThreadId: ThreadId.make("deploys"),
        relationshipToParent: null,
      },
    }),
    working("box-1", "subagents", { runtime: parked("subagents") }),
    working("box-2", "nightly", {
      runtime: parked("nightly"),
      scheduledTaskId: ScheduledTaskId.make("task-nightly"),
    }),
    working("box-2", "done-automation", {
      runtime: { ...working("box-2", "x").runtime!, status: "completed", activeRunId: null },
      scheduledTaskId: ScheduledTaskId.make("task-merge-queue"),
    }),
    working("box-1", "asking", { hasPendingApprovals: true }),
    working("box-2", "archived", { archivedAt: "2026-03-01T00:00:00.000Z" }),
  ];
  await using _screen = await render(
    <CommandPalette>
      <div />
    </CommandPalette>,
  );

  openCommandPalette({ query: "Send quick prompt" });
  await page.getByRole("option", { name: /Send quick prompt to working chats/ }).click();

  await vi.waitFor(() => expect(harness.startTurn).toHaveBeenCalledTimes(4));
  expect(harness.confirm).toHaveBeenCalledWith('Send "/bro where we at" to 4 working chats?');
  expect(harness.startTurn.mock.calls.map(([call]) => call)).toEqual([
    expect.objectContaining({
      environmentId: "box-1",
      input: expect.objectContaining({
        threadId: "deploys",
        message: expect.objectContaining({ text: "/bro where we at" }),
        dispatchMode: "queue",
      }),
    }),
    expect.objectContaining({
      environmentId: "box-2",
      input: expect.objectContaining({ threadId: "flaky-tests", dispatchMode: "queue" }),
    }),
    expect.objectContaining({ input: expect.objectContaining({ threadId: "subagents" }) }),
    expect.objectContaining({ input: expect.objectContaining({ threadId: "nightly" }) }),
  ]);
});
