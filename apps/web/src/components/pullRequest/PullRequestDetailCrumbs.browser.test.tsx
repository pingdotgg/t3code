import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { PullRequestDetailCrumbs } from "./PullRequestDetailCrumbs";

it("lays a right-to-left title out right to left in the condensed crumbs, so a long one keeps its opening words", async () => {
  const title = "إصلاح عرض الفواتير في لوحة التحكم عند تغيير العملة";
  await using screen = await render(
    <div style={{ width: 200 }}>
      <PullRequestDetailCrumbs
        detail={{
          url: "https://github.com/acme/app/pull/7",
          provider: "github",
          number: 7,
          repository: "acme/app",
          title,
        }}
        threadRef={null}
        toneClassName="text-success"
        condensed
        repositoryUrl={null}
        openOnHostText="Open on GitHub"
        onBack={undefined}
      />
    </div>,
  );
  const label = screen.getByText(title);
  await expect.element(label).toBeVisible();
  const element = label.element() as HTMLElement;
  const range = document.createRange();
  const text = element.firstChild!;
  range.setStart(text, 0);
  range.setEnd(text, "إصلاح".length);
  const word = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  expect(word.left).toBeGreaterThanOrEqual(box.left - 0.5);
  expect(word.right).toBeLessThanOrEqual(box.right + 0.5);
});
