import { msg } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { m, onCurrentMessagesChange } from "./messages";

const fontError = msg("The font could not be loaded.");

it("resolves m() in the language on screen at call time and tells listeners of a switch", async () => {
  const listener = vi.fn();
  const stop = onCurrentMessagesChange(listener);
  expect(m(fontError)).toBe("The font could not be loaded.");

  const screen = await render(<div />, { locale: "de" });
  expect(listener).toHaveBeenCalled();
  expect(m(fontError)).toBe("Die Schriftart konnte nicht geladen werden.");

  await screen.unmount();
  expect(m(fontError)).toBe("The font could not be loaded.");
  stop();
});
