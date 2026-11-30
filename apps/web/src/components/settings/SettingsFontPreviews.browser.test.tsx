import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { GhosttyTerminalSurface } from "~/terminal/ghostty/surface";
import { TerminalFontPreview } from "./SettingsFontPreviews";

it("scrolls Settings when wheeling over the initialized terminal preview", async () => {
  using create = vi.spyOn(GhosttyTerminalSurface, "create");
  await using screen = await render(
    <div data-testid="settings-scroll" className="h-96 w-160 overflow-y-auto">
      <div className="h-64" />
      <TerminalFontPreview family="monospace" size={13} />
      <button type="button">Next setting</button>
      <div className="h-160" />
    </div>,
  );
  await vi.waitFor(() => expect(create).toHaveBeenCalled());
  await Promise.all(create.mock.results.map((result) => result.value));
  const preview = screen.getByLabelText("Terminal font preview").element();
  const canvas = preview.querySelector("canvas");
  if (!canvas) throw new Error("Terminal preview canvas is missing");
  const viewport = screen.getByTestId("settings-scroll").element();

  viewport.scrollTop = 220;
  await userEvent.wheel(canvas, { delta: { y: -100 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(220));

  viewport.scrollTop = 220;
  await userEvent.wheel(canvas, { delta: { y: 100 } });
  await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(220));

  await userEvent.click(canvas);
  await expect.element(screen.getByRole("textbox", { name: "Terminal input" })).toHaveFocus();
  await userEvent.keyboard("preview");
  await userEvent.tab();
  await expect.element(screen.getByRole("button", { name: "Next setting" })).toHaveFocus();
});
