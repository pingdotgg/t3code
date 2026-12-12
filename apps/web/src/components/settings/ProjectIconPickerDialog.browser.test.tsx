import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ProjectIconPickerDialog } from "./ProjectIconPickerDialog";

import "~/index.css";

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
