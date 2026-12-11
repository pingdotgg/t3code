import type { IssueDetail } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { IssuePreviewCardBody } from "./IssueLinkPreview";

it("lays a right-to-left issue title out right to left, first word on the right", async () => {
  const title = "إصلاح خطأ API في لوحة التحكم";
  const detail = {
    scope: "owner/repo",
    key: "7",
    displayKey: "#7",
    title,
    state: { category: "open", name: "Open" },
    author: { login: "octocat" },
    createdAt: "2026-08-01T00:00:00Z",
  } as unknown as IssueDetail;
  await using _screen = await render(
    <div className="w-80">
      <IssuePreviewCardBody detail={detail} />
    </div>,
  );

  const label = page.getByText(title, { exact: true });
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  range.setStart(element.firstChild!, 0);
  range.setEnd(element.firstChild!, "إصلاح".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(box.right - word.right).toBeLessThan(word.width);
});
