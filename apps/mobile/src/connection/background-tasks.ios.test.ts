import * as Effect from "effect/Effect";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { TaskManagerTaskExecutor } from "expo-task-manager";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  tasks: new Map<string, TaskManagerTaskExecutor>(),
  appState: "background",
  canAccessStartupData: vi.fn(async () => true),
  refresh: vi.fn<(target: ScopedThreadRef | null) => Effect.Effect<boolean>>(),
  push: "",
  schedule: "",
  remove: vi.fn(),
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return mocks.appState;
    },
  },
}));
vi.mock("expo-task-manager", () => ({
  defineTask: (name: string, fn: TaskManagerTaskExecutor) => mocks.tasks.set(name, fn),
}));
vi.mock("expo-notifications", () => ({
  BackgroundNotificationTaskResult: { NewData: 0, NoData: 1, Failed: 2 },
  registerTaskAsync: async (name: string) => {
    mocks.push = name;
  },
}));
vi.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Success: 1, Failed: 2 },
  registerTaskAsync: async (name: string) => {
    mocks.schedule = name;
  },
  addExpirationListener: () => ({ remove: mocks.remove }),
}));
vi.mock("../features/agent-awareness/capabilities", () => ({
  supportsAgentAwarenessPush: () => true,
}));
vi.mock("../lib/protectedData", () => ({ canAccessStartupData: mocks.canAccessStartupData }));
vi.mock("./background-refresh", () => ({ refreshInBackground: mocks.refresh }));
import "./background-tasks.ios";

function run(taskName: string, data: unknown) {
  return mocks.tasks.get(taskName)!({
    data,
    error: null,
    executionInfo: { eventId: "1", taskName },
  });
}

it("refreshes just the notified thread without a tap, skipping foreground and unrelated pushes", async () => {
  const push = mocks.push;
  const body = { environmentId: "env", threadId: "thread" };
  mocks.refresh.mockReturnValue(Effect.succeed(true));
  expect(await run(push, { data: { body } })).toBe(0);
  expect(await run(push, { data: { dataString: JSON.stringify(body) } })).toBe(0);
  expect(await run(push, { data: { dataString: "{" } })).toBe(1);
  expect(await run(push, { data: { body: { ...body, threadId: "" } } })).toBe(1);
  expect(await run(push, { actionIdentifier: "tap" })).toBe(1);
  mocks.appState = "active";
  try {
    expect(await run(push, { data: { body } })).toBe(1);
  } finally {
    mocks.appState = "background";
  }
  expect(mocks.refresh.mock.calls).toEqual([[body], [body]]);
});

it("requests only environment lists on a scheduled wake", async () => {
  const scheduled = mocks.schedule;
  mocks.refresh.mockReturnValue(Effect.succeed(true));
  expect(await run(scheduled, {})).toBe(1);
  expect(mocks.refresh).toHaveBeenLastCalledWith(null);
  expect(mocks.remove).toHaveBeenCalledOnce();
});

it("finishes both kinds of wake immediately when startup data is locked", async () => {
  mocks.refresh.mockClear();
  mocks.canAccessStartupData.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  const body = { environmentId: "env", threadId: "thread" };
  expect(await run(mocks.push, { data: { body } })).toBe(1);
  expect(await run(mocks.schedule, {})).toBe(1);
  expect(mocks.refresh).not.toHaveBeenCalled();
});
