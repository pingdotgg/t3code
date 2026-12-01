import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { FileChip } from "./contextChipParts";

describe("FileChip", () => {
  it("previews a local SVG from a data URL, never a same-origin blob URL", async () => {
    const file = new File(
      ['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>'],
      "logo.svg",
      {
        type: "image/svg+xml",
      },
    );
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FileChip
          name="logo.svg"
          size="1 KB"
          isVideo={false}
          theme="light"
          accessibleLabel="logo.svg"
          tooltip="logo.svg"
          svgPreview={{ file }}
        />
      </AppAtomRegistryProvider>,
    );
    await expect
      .poll(() => screen.container.querySelector("img")?.getAttribute("src") ?? "")
      .toMatch(/^data:image\/svg\+xml;base64,/);
  });
});
