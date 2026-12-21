import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  requestConfirmDialog,
  requestRememberableConfirmDialog,
  resetConfirmDialogForTests,
} from "~/confirmDialog";
import { act, render } from "../../../test/render";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

describe("dialog initial focus", () => {
  it.each([
    {
      label: "destructive opt-in",
      options: { variant: "destructive", initialFocus: "confirm" },
      focused: "Cancel",
      confirmed: false,
    },
    { label: "opt-in", options: { initialFocus: "confirm" }, focused: "Confirm", confirmed: true },
  ] as const)(
    "focuses $focused for a $label confirmation",
    async ({ options, focused, confirmed }) => {
      resetConfirmDialogForTests();
      await using _screen = await render(<ConfirmDialogHost />);
      let confirmation: Promise<boolean> | undefined;
      await act(() => {
        confirmation = requestConfirmDialog("Continue?", options);
      });

      await expect.element(page.getByRole("button", { name: focused, exact: true })).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await expect(confirmation).resolves.toBe(confirmed);
    },
  );

  it("renders a remember checkbox on rememberable confirmations and resets it for the next dialog", async () => {
    resetConfirmDialogForTests();
    await using _screen = await render(<ConfirmDialogHost />);
    let first: ReturnType<typeof requestRememberableConfirmDialog>;
    await act(() => {
      first = requestRememberableConfirmDialog(
        "Allow heygen to run internal_widget_event?\n{}",
        "Remember my choice for internal_widget_event",
      );
    });

    const checkbox = page.getByRole("checkbox", {
      name: "Remember my choice for internal_widget_event",
    });
    await expect.element(checkbox).not.toBeChecked();
    await userEvent.click(checkbox);
    await expect.element(checkbox).toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    await expect(first).resolves.toEqual({ confirmed: false, remembered: true });

    let second: ReturnType<typeof requestRememberableConfirmDialog>;
    await act(() => {
      second = requestRememberableConfirmDialog(
        "Allow heygen to run other_tool?\n{}",
        "Remember my choice for other_tool",
      );
    });
    const secondCheckbox = page.getByRole("checkbox", {
      name: "Remember my choice for other_tool",
    });
    await expect.element(secondCheckbox).not.toBeChecked();
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await expect(second).resolves.toEqual({ confirmed: true, remembered: false });
  });
});
