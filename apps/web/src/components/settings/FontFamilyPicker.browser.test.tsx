import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

it("lists only fixed-width fonts when the setting requires monospace", async () => {
  const original = Object.getOwnPropertyDescriptor(window, "queryLocalFonts");
  using _queryLocalFonts = {
    [Symbol.dispose]: () => {
      if (original) Object.defineProperty(window, "queryLocalFonts", original);
      else Reflect.deleteProperty(window, "queryLocalFonts");
    },
  };
  // Generic families keep the monospace probe deterministic regardless of installed fonts.
  Object.defineProperty(window, "queryLocalFonts", {
    configurable: true,
    value: async () => [{ family: "monospace" }, { family: "serif" }],
  });
  // The picker reads font enumeration support at import time, so import it after the stub.
  const { FontFamilyPicker, discoverInstalledFonts, useFontEnumeration } =
    await import("./FontFamilyPicker");

  function Pickers() {
    const enumeration = useFontEnumeration();
    if (enumeration.status !== "granted") return null;
    return (
      <>
        <FontFamilyPicker
          ariaLabel="Code font family"
          defaultFamily="Default font"
          selectedFamily=""
          requireMonospace
          onSelect={() => {}}
        />
        <FontFamilyPicker
          ariaLabel="Interface font family"
          defaultFamily="Default font"
          selectedFamily=""
          onSelect={() => {}}
        />
      </>
    );
  }

  discoverInstalledFonts();
  await using screen = await render(<Pickers />);

  await userEvent.click(screen.getByRole("combobox", { name: "Code font family" }));
  await expect.element(screen.getByRole("option", { name: "monospace" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "serif" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByRole("combobox", { name: "Interface font family" }));
  await expect.element(screen.getByRole("option", { name: "monospace" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "serif" })).toBeVisible();
});
