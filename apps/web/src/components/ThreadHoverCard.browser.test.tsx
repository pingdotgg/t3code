import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { ThreadHoverCard } from "./ThreadHoverCard";

it("lays a right-to-left thread title out right to left", async () => {
  const title = "إصلاح صفحة تسجيل الدخول في التطبيق";
  await using screen = await render(
    <ThreadHoverCard title={title}>
      <div>details</div>
    </ThreadHoverCard>,
  );

  await expect.element(screen.getByText(title)).toHaveAttribute("dir", "rtl");
});
