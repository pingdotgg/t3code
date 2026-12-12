import "~/index.css";

import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TimelineMinimap } from "./TimelineMinimap";

it("lays a right-to-left message preview out right to left", async () => {
  await using _ = await render(
    <div style={{ position: "relative", height: 400 }}>
      <TimelineMinimap
        hasPersistentGutter
        hitStrip={{ left: 0, width: 24 }}
        currentIndex={0}
        atEnd={false}
        items={[
          {
            id: "user-1",
            rowIndex: 0,
            userText: "راجع ملف الإعدادات قبل النشر وتأكد من أن كل الاختبارات تمر بنجاح",
            assistantText: "تمت مراجعة الملف وكل الاختبارات ناجحة",
          },
          { id: "user-2", rowIndex: 2, userText: "Ship it", assistantText: null },
        ]}
        stripMap={new Map()}
        onWheel={() => {}}
        onSelect={() => {}}
      />
    </div>,
  );

  const button = page.getByRole("button", { name: /^Jump to message/ });
  (button.element() as HTMLButtonElement).focus();
  const preview = await page.getByText("راجع ملف الإعدادات", { exact: false }).findElement();
  expect(preview.getAttribute("dir")).toBe("rtl");
  const reply = page.getByText("تمت مراجعة الملف", { exact: false }).element();
  expect(reply.getAttribute("dir")).toBe("rtl");
});
