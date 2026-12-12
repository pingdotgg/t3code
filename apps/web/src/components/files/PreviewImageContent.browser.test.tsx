import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";
import { __resetClientSettingsPersistenceForTests } from "~/hooks/useSettings";
import { decodeImagePreview } from "./decodeImagePreview";
import PreviewImageContent from "./PreviewImageContent";
import { PreviewError } from "./previewFailure";

vi.mock("./decodeImagePreview", () => ({ decodeImagePreview: vi.fn() }));

function png(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.toDataURL("image/png");
}

it("fits the image inside a pane with a fractional width", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500.5px;height:600px";
  await using _screen = await render(
    <PreviewImageContent src={png(1600, 900)} name="wide.png" mimeType="image/png" />,
    { container: host },
  );
  const image = host.querySelector("img")!;
  const padding = 32;

  await vi.waitFor(() => {
    const width = image.getBoundingClientRect().width + padding;
    expect(width).toBeGreaterThan(499.5);
    expect(width).toBeLessThanOrEqual(500.5);
  });
});

it("releases a pending image when the preview closes", async () => {
  const session = cdp();
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-preview.png" }] });
  try {
    await using screen = await render(
      <StrictMode>
        <PreviewImageContent src="/pending-preview.png" name="pending-preview.png" />
      </StrictMode>,
    );
    const image = screen.container.querySelector("img")!;
    expect(image.complete).toBe(false);
    await screen.unmount();
    expect(image.hasAttribute("src")).toBe(false);
  } finally {
    await session.send("Fetch.disable");
  }
});

it("fits a retried TIFF to the pane and follows later resizes", async () => {
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
  const decoded = await fetch(png(1600, 900)).then((response) => response.blob());
  vi.mocked(decodeImagePreview)
    .mockRejectedValueOnce(
      new PreviewError({ code: "document-too-large", sizeBytes: 51 * 1024 * 1024 }),
    )
    .mockResolvedValueOnce(decoded);
  await using screen = await render(
    <PreviewImageContent src="data:image/tiff,invalid" name="scan.tiff" />,
    { container: host },
  );

  await screen.getByRole("button", { name: "Load anyway" }).click();
  await vi.waitFor(() => {
    expect(host.querySelector("img")?.getBoundingClientRect().width).toBeCloseTo(468);
  });

  host.style.width = "340px";
  await vi.waitFor(() => {
    expect(host.querySelector("img")?.getBoundingClientRect().width).toBeCloseTo(308);
  });
});
