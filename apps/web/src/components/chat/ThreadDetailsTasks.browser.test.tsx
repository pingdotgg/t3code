import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";

// The card reads only the steps of the lead's list.
const finishedLeadPlan = {
  steps: [{ id: "1", text: "Delegate the review", status: "completed" }],
} as unknown as TaskListPlan;

it("says subagents are working instead of all done while delegated work runs", async () => {
  const onShowSubagents = vi.fn();
  await using _screen = await render(
    <ThreadDetailsTasks
      plan={finishedLeadPlan}
      compact
      subagentsWorking
      onShowSubagents={onShowSubagents}
    />,
  );

  await expect.element(page.getByText("All done")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Subagents working" }).click();
  expect(onShowSubagents).toHaveBeenCalledOnce();
});
