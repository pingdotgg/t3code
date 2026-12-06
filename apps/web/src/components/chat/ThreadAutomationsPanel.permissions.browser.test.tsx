import { EnvironmentId, ThreadId, ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  run: vi.fn(),
  tasks: [] as ScheduledTask[],
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: state.tasks }, error: null })) as never,
}));

import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
  nextRunAt: "2026-10-18T12:05:00.000Z",
} as ScheduledTask;

async function setup(tasks: ScheduledTask[] = [task]) {
  state.allowed = true;
  state.tasks = tasks;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { screen, renderPanel, byLabel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  const run = page.getByRole("button", { name: "Run Daily review now" }).element();
  expect(run.hasAttribute("disabled")).toBe(!allowed);
  await act(async () => run.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("updates the next-run label while the task stays unchanged", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(new Date("2026-10-18T12:00:00.000Z"));
  await using fixture = await setup();
  const { screen } = fixture;
  const { container } = screen;
  await screen.rerender(
    <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
  );
  expect(container.textContent).toContain("in 5m");

  await act(async () => vi.advanceTimersByTime(60_000));
  expect(container.textContent).toContain("in 4m");
});

it("caps long automation lists with a reversible Show more / Show less toggle", async () => {
  const tasks = Array.from({ length: 6 }, (_, index) => ({
    ...task,
    id: ScheduledTaskId.make(`task-${index + 1}`),
    title: `Task ${index + 1}`,
    nextRunAt: `2026-10-18T12:0${index + 1}:00.000Z`,
  })) as ScheduledTask[];
  await using fixture = await setup(tasks);
  await fixture.renderPanel();

  await expect.element(page.getByText("Task 4", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Task 5", { exact: true })).not.toBeInTheDocument();
  const more = page.getByRole("button", { name: "Show 2 more" });
  await expect.element(more).toHaveAttribute("aria-expanded", "false");

  await more.click();
  await expect.element(page.getByText("Task 6", { exact: true })).toBeVisible();
  const less = page.getByRole("button", { name: "Show less" });
  await expect.element(less).toHaveAttribute("aria-expanded", "true");

  await less.click();
  await expect.element(page.getByText("Task 5", { exact: true })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Show 2 more" })).toBeVisible();
});
