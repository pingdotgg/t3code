import type { LanGroupId, LanGroupTaskId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting, useLanGroupView } from "../client/hooks";
import { LanGroupMessageCardView } from "./LanGroupMessageCardView";

const GROUP = "group-export" as LanGroupId;

/** The chat's card messages, as the group page renders them. */
function Cards({ onOpenTask }: { readonly onOpenTask: (taskId: LanGroupTaskId) => void }) {
  const view = useLanGroupView(GROUP);
  return (
    <div className="flex flex-col gap-3">
      {view.snapshot?.messages.flatMap((message) =>
        message.card === null
          ? []
          : [
              <LanGroupMessageCardView
                key={message.id}
                groupId={GROUP}
                card={message.card}
                view={view}
                onOpenTask={onOpenTask}
              />,
            ],
      )}
    </div>
  );
}

it("lets the owner put a draft on the board, and opens a task from its progress card", async () => {
  setLanGroupClientForTesting(createFakeLanGroupClient());
  using _client = { [Symbol.dispose]: () => setLanGroupClientForTesting(null) };
  const onOpenTask = vi.fn();
  await using screen = await render(<Cards onOpenTask={onOpenTask} />);

  await expect.element(screen.getByText("整理财务部历史 CSV 样本")).toBeVisible();
  await expect.element(screen.getByText("Waiting for the owner")).toBeVisible();
  await expect.element(screen.getByText("Checks running")).toBeVisible();
  await expect.element(screen.getByText("Checks passed")).toBeVisible();
  await expect.element(screen.getByText("after 1")).toBeVisible();
  // What each task tells whoever does it is in view before the owner confirms.
  await expect.element(screen.getByText("列出所有不一致的字段")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Confirm and add to the group board" }));
  await expect.element(screen.getByText("Waiting for the owner")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(screen.getByText("On the group board").elements()).toHaveLength(2));
  await expect.element(screen.getByText("列出所有不一致的字段")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Show details" }));
  await expect.element(screen.getByText("列出所有不一致的字段")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "View" }).nth(1));
  expect(onOpenTask).toHaveBeenCalledWith("task-tests");
});
