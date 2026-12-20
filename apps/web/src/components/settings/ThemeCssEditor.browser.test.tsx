import { page, userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { ThemeCssEditor } from "./ThemeCssEditor";

it.each([
  ["forward", 1, "{ArrowRight}", "Ln 1, Col 3"],
  ["backward", 6, "{ArrowLeft}", "Ln 2, Col 2"],
] as const)(
  "reports the caret at the active end of a %s selection",
  async (_direction, from, arrow, label) => {
    await using _screen = await render(
      <ThemeCssEditor value={"a {\n  b\n}"} onChange={() => {}} />,
    );
    const editor = page.getByLabelText("Custom CSS").element() as HTMLTextAreaElement;
    editor.focus();
    editor.setSelectionRange(from, from);
    await userEvent.keyboard(`{Shift>}${arrow}{/Shift}`);
    await expect.element(page.getByText(label)).toBeVisible();
  },
);
