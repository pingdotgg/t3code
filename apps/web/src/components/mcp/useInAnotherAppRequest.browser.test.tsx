import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { openUseInAnotherApp, UseInAnotherAppDialogHost } from "./useInAnotherAppRequest";

import "~/index.css";

describe("UseInAnotherAppDialogHost", () => {
  it("loads the wizard when opened and unmounts it when dismissed", async () => {
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <UseInAnotherAppDialogHost />
      </AppAtomRegistryProvider>,
    );
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await act(() => openUseInAnotherApp(null));
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText("Connect to an environment first.")).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
