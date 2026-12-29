import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThemeEditorHost } from "./ThemeEditorHost";
import { useThemeEditorStore } from "./themeEditorStore";

function openEditor() {
  useThemeEditorStore.getState().openThemeEditor({
    editingThemeId: null,
    seedThemeId: null,
    seedName: null,
    initialAppearance: "dark",
  });
}

function Fixture({ hideOpener = false }) {
  return (
    <>
      {!hideOpener && <button onClick={openEditor}>Open editor</button>}
      <button onClick={openEditor}>Replace session</button>
      <button onClick={() => useThemeEditorStore.getState().closeThemeEditor()}>Outside</button>
      <ThemeEditorHost />
    </>
  );
}

const opener = page.getByRole("button", { name: "Open editor" });
const close = page.getByRole("button", { name: "Close the theme editor" });

it.each(["Escape", "Close", "Cancel"])("returns focus to the opener on %s", async (action) => {
  useThemeEditorStore.getState().closeThemeEditor();
  await using _screen = await render(<Fixture />);
  await opener.click();
  await expect.element(close).toBeVisible();
  if (action === "Escape") {
    (close.element() as HTMLElement).focus();
    await userEvent.keyboard("{Escape}");
  } else if (action === "Close") {
    await close.click();
  } else {
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await expect.element(close).not.toBeInTheDocument();
  expect(document.activeElement).toBe(opener.element());
});

it("leaves focus on the external control that closed the editor", async () => {
  useThemeEditorStore.getState().closeThemeEditor();
  await using _screen = await render(<Fixture />);
  await opener.click();
  await expect.element(close).toBeVisible();
  const outside = page.getByRole("button", { name: "Outside" });
  await outside.click();
  await expect.element(close).not.toBeInTheDocument();
  expect(document.activeElement).toBe(outside.element());
});

it("can close after the opener unmounts", async () => {
  useThemeEditorStore.getState().closeThemeEditor();
  await using screen = await render(<Fixture />);
  await opener.click();
  await expect.element(close).toBeVisible();
  await screen.rerender(<Fixture hideOpener />);
  await close.click();
  await expect.element(close).not.toBeInTheDocument();
  expect(document.activeElement).toBe(document.body);
});

it("returns focus only to the latest session's opener", async () => {
  useThemeEditorStore.getState().closeThemeEditor();
  await using _screen = await render(<Fixture />);
  await opener.click();
  await expect.element(close).toBeVisible();
  const replacement = page.getByRole("button", { name: "Replace session" });
  await replacement.click();
  await close.click();
  await expect.element(close).not.toBeInTheDocument();
  expect(document.activeElement).toBe(replacement.element());
});
