import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { FileChip, ImageChipButton } from "./contextChipParts";

describe("FileChip", () => {
  it("previews a local SVG from a data URL, like archive images", async () => {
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
          suffix="upload failed"
          tooltip="logo.svg"
          svgPreview={{ file }}
        />
      </AppAtomRegistryProvider>,
    );
    await expect
      .poll(() => screen.container.querySelector("img")?.getAttribute("src") ?? "")
      .toMatch(/^data:image\/svg\+xml;base64,/);
    await expect
      .element(screen.getByRole("button", { name: "logo.svg, upload failed" }))
      .toBeInTheDocument();
  });
});

describe("ImageChipButton", () => {
  it("keeps the upload status in its accessible label", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ImageChipButton
          name="photo.png"
          previewUrl={undefined}
          size="1 KB"
          suffix="upload failed"
          onClick={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await expect
      .element(
        screen.getByRole("button", { name: "Image attachment, photo.png, 1 KB, upload failed" }),
      )
      .toBeInTheDocument();
  });
});
