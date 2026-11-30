import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import type { ChangeRequestTermKind } from "./changeRequestTerm";
import { PullRequestActivityUnavailableState } from "./PullRequestActivityUnavailableState";

it("uses the Turkish activity label for the current host's request type", async () => {
  const translations = await getTranslationsSnapshot("tr");
  const activity = (term: ChangeRequestTermKind) => (
    <GTProvider locale="tr" translations={translations}>
      <PullRequestActivityUnavailableState term={term} error="" onRetry={() => {}} />
    </GTProvider>
  );

  await using screen = await render(activity("pr"));
  await expect.element(screen.getByText("Pull request etkinliği yüklenemedi")).toBeVisible();
  await screen.rerender(activity("mr"));
  await expect.element(screen.getByText("Birleştirme isteği etkinliği yüklenemedi")).toBeVisible();
  await screen.rerender(activity("cr"));
  await expect.element(screen.getByText("Değişiklik isteği etkinliği yüklenemedi")).toBeVisible();
});
