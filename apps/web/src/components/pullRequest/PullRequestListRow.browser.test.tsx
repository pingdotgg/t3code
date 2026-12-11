import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PullRequestRowLines } from "./PullRequestListRow";

it("lays out a right-to-left title right to left so truncation keeps its opening words", async () => {
  const title = "إصلاح عرض العناوين الطويلة في قائمة طلبات السحب";
  await using _screen = await render(<PullRequestRowLines number="#1" title={title} />);

  await expect.element(page.getByText(title)).toHaveAttribute("dir", "rtl");
});
