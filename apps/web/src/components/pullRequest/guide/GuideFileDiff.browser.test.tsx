import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";

import { DiffWorkerPoolProvider } from "../../DiffWorkerPoolProvider";
import type { ExcerptCommenting } from "./GuideExcerpt";
import { GuideFileDiff } from "./GuideFileDiff";

const file = parsePatchFiles(
  "diff --git a/guide.ts b/guide.ts\n--- a/guide.ts\n+++ b/guide.ts\n@@ -1 +1 @@\n-old\n+new\n",
  { cacheKeyPrefix: "guide-file-diff-test" },
)[0]!.files[0]!;

const commenting: ExcerptCommenting = {
  canComment: true,
  rangeComments: false,
  completionScope: null,
  draftScope: { environmentId: EnvironmentId.make("environment"), key: "guide-file-diff-test" },
  pending: [],
  onComment: () => {},
  onRemove: () => {},
  onAskAgent: null,
};

// The guide draws its diffs inside the worker pool, as GuideStop does.
const view = (
  <DiffWorkerPoolProvider>
    <GuideFileDiff
      path="guide.ts"
      file={file}
      commenting={commenting}
      loadDiffFiles={() => Promise.reject(new Error("not loaded in this test"))}
    />
  </DiffWorkerPoolProvider>
);

const addedLine = () =>
  [...document.querySelectorAll("*")]
    .map((element) =>
      element.shadowRoot?.querySelector<HTMLElement>(
        '[data-column-number="1"][data-line-type="change-addition"]',
      ),
    )
    .find((cell) => cell != null);

it("brings back a comment typed on a guide file after the guide was closed, until it is cancelled", async () => {
  {
    await using screen = await render(view);
    await vi.waitFor(() => expect(addedLine()).toBeDefined(), { timeout: 10_000 });
    await userEvent.click(addedLine()!);
    await screen.getByRole("textbox").fill("Ask about this later");
  }
  {
    await using screen = await render(view);
    await expect.element(screen.getByRole("textbox")).toHaveValue("Ask about this later");
    await screen.getByRole("button", { name: "Cancel" }).click();
  }
  await using screen = await render(view);
  await vi.waitFor(() => expect(addedLine()).toBeDefined(), { timeout: 10_000 });
  expect(screen.container.querySelector("textarea")).toBeNull();
});
