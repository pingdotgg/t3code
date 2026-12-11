import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { ThreadContextChip } from "./ThreadContextChip";

it("lays a right-to-left thread title out right to left, so a cut chip keeps its opening words", async () => {
  const title = "إصلاح صفحة تسجيل الدخول في التطبيق بعد التحديث";
  await using screen = await render(
    <div style={{ width: 160 }}>
      <ThreadContextChip
        record={{
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread"),
          title,
        }}
        projectId={null}
      />
    </div>,
  );
  const label = screen.getByText(title);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  range.setStart(element.firstChild!, 0);
  range.setEnd(element.firstChild!, "إصلاح".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
