import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { FileChip } from "./contextChipParts";

vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (environmentId: EnvironmentId | null) =>
    environmentId === null ? { _tag: "Loading" as const } : { _tag: "Failure" as const },
}));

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

  it("falls back to the file chip when a sent SVG's URL cannot be made", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FileChip
          name="diagram.svg"
          size="4 KB"
          isVideo={false}
          theme="light"
          accessibleLabel="diagram.svg"
          tooltip="diagram.svg"
          onOpen={() => undefined}
          svgPreview={{ environmentId: EnvironmentId.make("environment"), attachmentId: "a" }}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "diagram.svg" })).toBeInTheDocument();
    expect(screen.container.querySelector('[data-icon-token="svg"]')).not.toBeNull();
  });
});
