import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { TodoGroups } from "./ThreadTodosPanel";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";

it("does not say All done while a child still works after the lead finishes", async () => {
  const open = vi.fn();
  const plan = { steps: [{ id: "one", text: "Delegate review", status: "completed" as const }] };
  await using screen = await render(
    <div className="w-96">
      <ThreadDetailsTasks plan={plan} compact={false} activeChildren openTodos={open} />
    </div>,
    { router: false },
  ); // Standalone card with a local callback.
  await expect.element(screen.getByText("All done")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Subagents working")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show todos" }));
  expect(open).toHaveBeenCalledOnce();
});

it("keeps identically numbered lead and agent steps distinct when filtering and opening a child", async () => {
  const agentId = ThreadId.make("child");
  const groups = [
    {
      key: "lead",
      id: null,
      title: "Lead",
      steps: [{ id: "1", status: "completed", text: "Read spec" }],
    },
    {
      key: "agent",
      id: agentId,
      title: "Reviewer",
      steps: [
        { id: "1", status: "running", text: "Check logic" },
        { id: "2", status: "pending", text: "Report" },
      ],
    },
    { key: "native", id: null, title: "Builder", steps: null },
  ] as const;
  const open = vi.fn();
  await using screen = await render(
    <TodoGroups groups={groups} loading={false} refresh={null} open={open} />,
    { router: false },
  ); // Group presentation is independent of route.
  await expect.element(screen.getByText("1/3", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Read spec")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Open only" }));
  await expect.element(screen.getByText("Read spec")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Check logic")).toBeVisible();
  await expect.element(screen.getByText("Task list unavailable")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Open Reviewer" }));
  expect(open).toHaveBeenCalledExactlyOnceWith(agentId);
});
