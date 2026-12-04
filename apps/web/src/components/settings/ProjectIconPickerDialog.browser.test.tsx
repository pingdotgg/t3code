import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ProjectIconPickerDialog } from "./ProjectIconPickerDialog";

import "~/index.css";

it("Escape in the icon search clears it without closing the dialog", async () => {
  const onOpenChange = vi.fn();
  await using _screen = await render(
    <ProjectIconPickerDialog
      current={null}
      projectName="Project"
      open
      onOpenChange={onOpenChange}
      onSelect={() => {}}
    />,
  );
  const search = page.getByRole("searchbox", { name: "Search Lucide icons" });
  await expect.element(search).toHaveAttribute("type", "text");
  await userEvent.fill(search, "rocket");
  for (const composition of [
    { key: "Escape", isComposing: true, keyCode: 27 },
    { key: "Escape", isComposing: false, keyCode: 229 },
  ]) {
    // Safari ends the composition just before the Escape keydown.
    await act(() => {
      search.element().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      search
        .element()
        .dispatchEvent(new KeyboardEvent("keydown", { ...composition, bubbles: true }));
    });
    await expect.element(search).toHaveValue("rocket");
  }

  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toHaveFocus();
  // Holding Escape repeats the keydown, which must not also close the dialog.
  await act(() => {
    search
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true }));
  });
  expect(onOpenChange).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onOpenChange.mock.calls.map(([open]) => open)).toEqual([false]);
});

it("Enter in the Letters field saves a valid monogram and ignores an invalid one", async () => {
  const onOpenChange = vi.fn();
  const onSelect = vi.fn();
  await using _screen = await render(
    <ProjectIconPickerDialog
      current={null}
      projectName="Project"
      open
      onOpenChange={onOpenChange}
      onSelect={onSelect}
    />,
  );
  await page.getByRole("button", { name: "Monogram" }).click();
  const letters = page.getByLabelText("Letters");
  await userEvent.fill(letters, "ABC");
  await userEvent.keyboard("{Enter}");
  expect(onSelect).not.toHaveBeenCalled();

  await userEvent.fill(letters, "ab");
  await act(() => {
    letters
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
  });
  expect(onSelect).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  expect(onSelect.mock.calls).toEqual([
    [{ kind: "monogram", text: "AB", color: expect.any(String) }],
  ]);
  expect(onOpenChange.mock.calls).toEqual([[false]]);
});

it("Enter in the custom emoji field saves the pasted emoji", async () => {
  const onSelect = vi.fn();
  await using _screen = await render(
    <ProjectIconPickerDialog
      current={null}
      projectName="Project"
      open
      onOpenChange={() => {}}
      onSelect={onSelect}
    />,
  );
  await page.getByRole("button", { name: "Emoji", exact: true }).click();
  await userEvent.fill(page.getByLabelText("Custom emoji"), "🦀");
  await userEvent.keyboard("{Enter}");
  expect(onSelect.mock.calls).toEqual([[{ kind: "emoji", emoji: "🦀" }]]);
});
