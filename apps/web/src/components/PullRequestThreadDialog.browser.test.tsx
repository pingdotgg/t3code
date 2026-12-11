import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { gitEnvironment } from "~/state/git";
import { render } from "../../test/render";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";

it("lays a right-to-left pull request title out right to left, so a long one keeps its opening words", async () => {
  const title =
    "إصلاح عرض الفواتير في لوحة التحكم عند تغيير العملة وإعادة حساب الضرائب لكل الفواتير المفتوحة في الحساب الرئيسي";
  const environmentId = EnvironmentId.make("environment");
  const registry = AtomRegistry.make({
    initialValues: [
      [
        gitEnvironment.pullRequestResolution({
          environmentId,
          input: { cwd: "/workspace", reference: "42" },
        }),
        AsyncResult.success({
          pullRequest: {
            number: 42,
            title,
            url: "https://github.com/acme/demo-app/pull/42",
            baseBranch: "main",
            headBranch: "feature/invoices",
            state: "open",
          },
        }),
      ],
    ],
  });
  await using _screen = await render(
    <RegistryContext.Provider value={registry}>
      <PullRequestThreadDialog
        open
        environmentId={environmentId}
        threadId={ThreadId.make("thread")}
        cwd="/workspace"
        initialReference="#42"
        onOpenChange={() => {}}
        onPrepared={() => {}}
      />
    </RegistryContext.Provider>,
  );
  const label = page.getByText(title, { exact: true });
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
