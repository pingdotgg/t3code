import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import "../index.css";
import { LayoutOnboarding } from "./LayoutOnboarding";
import { useLayoutStore } from "./layoutStore";

it("the tour's overview step does not count its own zoom-out as tried", async () => {
  localStorage.removeItem("t3code:layout-tour:v1");
  localStorage.removeItem("t3code:layout-learned:v1");
  {
    // The welcome in German: a plain message, one with values and a <T>, from the catalog.
    await using _german = await render(<LayoutOnboarding />, { locale: "de" });
    await expect.element(page.getByText("Alles ist ein Tab", { exact: true })).toBeVisible();
    await expect
      .element(page.getByText("Ctrl+J für ein Terminal, Ctrl+D für den Diff.", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Zeig es mir" })).toBeVisible();
  }
  await using _screen = await render(
    <>
      {/* A sized anchor: a popover hides while its anchor is out of view. */}
      <div data-layout-strip="" style={{ width: 320, height: 32 }} />
      <LayoutOnboarding />
    </>,
  );
  await userEvent.click(page.getByRole("button", { name: "Show me" }));
  for (let step = 1; step <= 3; step++) {
    await expect.element(page.getByText(`${step} of 5`)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Next" }));
  }
  await expect.element(page.getByText("4 of 5")).toBeVisible();
  expect(useLayoutStore.getState().overviewOpen).toBe(true);
  await expect.element(page.getByText("Tried")).not.toBeInTheDocument();
});
