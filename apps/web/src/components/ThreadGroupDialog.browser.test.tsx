import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../test/render";
import { ThreadGroupChoice } from "./ThreadGroupDialog";

const groupName = "إصلاح صفحة تسجيل الدخول في التطبيق بعد التحديث الأخير للنظام الجديد";

it("lays a right-to-left group name out right to left, so a cut row keeps its opening words", async () => {
  await using screen = await render(
    <div className="flex flex-col" style={{ width: 380 }}>
      <ThreadGroupChoice
        group={{ id: "group", name: groupName } as never}
        disabled={false}
        onChoose={() => {}}
      />
    </div>,
  );
  const label = screen.getByText(groupName);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  expect(element.scrollWidth).toBeGreaterThan(element.clientWidth);
  const range = document.createRange();
  range.setStart(element.firstChild!, 0);
  range.setEnd(element.firstChild!, "إصلاح".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
