import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { PullRequestStackLayerContent } from "./PullRequestStackLayerContent";

it("lays a right-to-left layer title out right to left, so a cut title keeps its opening words", async () => {
  const title = "إصلاح صفحة تسجيل الدخول في التطبيق بعد التحديث الأخير";
  await using screen = await render(
    <div style={{ width: 200, display: "flex" }}>
      <PullRequestStackLayerContent
        terminology={sourceControlClients.get("github").changeRequest}
        layer={{ number: 2, headBranch: "feature", headSha: "abc123", state: "open", title }}
      />
    </div>,
  );
  const label = screen.getByText(title, { exact: true });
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
