import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

// Generic families keep the monospace probe deterministic regardless of installed fonts.
Object.assign(window, {
  queryLocalFonts: async () => [{ family: "monospace" }, { family: "serif" }],
});
const { FontFamilyPicker, discoverInstalledFonts, useFontEnumeration } =
  await import("./FontFamilyPicker");

function Picker({ requireMonospace }: { requireMonospace: boolean }) {
  const enumeration = useFontEnumeration();
  if (enumeration.status !== "granted") return null;
  return (
    <FontFamilyPicker
      ariaLabel="Font family"
      defaultFamily="Default font"
      selectedFamily=""
      requireMonospace={requireMonospace}
      onSelect={() => {}}
    />
  );
}

it("lists only fixed-width fonts when the setting requires monospace", async () => {
  discoverInstalledFonts();
  await using screen = await render(<Picker requireMonospace />);

  await userEvent.click(screen.getByRole("combobox", { name: "Font family" }));

  await expect.element(screen.getByRole("option", { name: "monospace" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "serif" })).not.toBeInTheDocument();
});

it("lists every font when the setting accepts proportional fonts", async () => {
  discoverInstalledFonts();
  await using screen = await render(<Picker requireMonospace={false} />);

  await userEvent.click(screen.getByRole("combobox", { name: "Font family" }));

  await expect.element(screen.getByRole("option", { name: "monospace" })).toBeVisible();
  await expect.element(screen.getByRole("option", { name: "serif" })).toBeVisible();
});
