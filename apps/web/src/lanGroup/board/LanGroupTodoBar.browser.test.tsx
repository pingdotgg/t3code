import "~/index.css";

import type { LanGroupId, LanGroupTaskId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { LanGroupMessageCardView } from "../ai/LanGroupMessageCardView";
import { createFakeLanGroupClient } from "../client/fakeClient";
import { setLanGroupClientForTesting, useLanGroupView } from "../client/hooks";
import { LanGroupMembersPanel } from "../shell/LanGroupMembersPanel";
import { readMessageFocus } from "../shell/mentionAlerts";
import { LanGroupTodoBar } from "./LanGroupTodoBar";

const GROUP = "group-export" as LanGroupId;

/** The top of the group page with the chat's cards and the members beside them. */
function GroupPage({ onOpenTask }: { readonly onOpenTask: (taskId: LanGroupTaskId) => void }) {
  const view = useLanGroupView(GROUP);
  const snapshot = view.snapshot;
  if (snapshot === null) return null;
  return (
    <div className="flex w-[1100px] flex-col">
      <LanGroupTodoBar groupId={GROUP} snapshot={snapshot} onOpenTask={onOpenTask} />
      <div className="flex">
        <div className="flex flex-1 flex-col gap-3">
          {snapshot.messages.flatMap((message) =>
            message.card?.type === "task-progress"
              ? [
                  <LanGroupMessageCardView
                    key={message.id}
                    groupId={GROUP}
                    card={message.card}
                    view={view}
                    onOpenTask={onOpenTask}
                  />,
                ]
              : [],
          )}
        </div>
        <LanGroupMembersPanel snapshot={snapshot} onOpenTask={onOpenTask} />
      </div>
    </div>
  );
}

function asMember(who: "zhangsan" | "lisi"): Disposable {
  localStorage.setItem("t3.lanGroup.fakeAs", who);
  setLanGroupClientForTesting(createFakeLanGroupClient());
  return {
    [Symbol.dispose]() {
      setLanGroupClientForTesting(null);
      localStorage.removeItem("t3.lanGroup.fakeAs");
    },
  };
}

it("lists what waits for me and accepts my AI's job from its progress card", async () => {
  using _member = asMember("lisi");
  await page.viewport(1240, 860);
  const onOpenTask = vi.fn();
  await using screen = await render(<GroupPage onOpenTask={onOpenTask} />);

  // My AI waits for my yes on the tests; the click goes to its card in the chat.
  const bar = page.getByRole("region", { name: "Waiting for you" });
  await expect.element(bar.getByText("Waiting for you · 1")).toBeVisible();
  await bar.getByRole("button", { name: "Accept “补导出测试” for your AI" }).click();
  expect(readMessageFocus()).toMatchObject({ groupId: GROUP, messageId: "msg-6" });

  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect
    .element(screen.getByText("Accepted. The AI starts once it has a project to work in."))
    .toBeVisible();
  await expect.element(bar).not.toBeInTheDocument();
});

it("shows the owner the draft to confirm, and the group's recent tasks", async () => {
  using _member = asMember("zhangsan");
  await page.viewport(1240, 860);
  const onOpenTask = vi.fn();
  await using screen = await render(<GroupPage onOpenTask={onOpenTask} />);

  await page.getByRole("button", { name: "Confirm the draft “整理财务部历史 CSV 样本”" }).click();
  expect(readMessageFocus()).toMatchObject({ groupId: GROUP, messageId: "msg-8" });
  // The job waits on 李四's machine, not mine.
  expect(screen.container.textContent).not.toContain("for your AI");

  await expect.element(screen.getByText("Work tasks")).toBeVisible();
  await page.getByRole("button", { name: /^验收 Excel 导出/ }).click();
  expect(onOpenTask).toHaveBeenCalledWith("task-review");
});
