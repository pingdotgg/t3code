import { expect, it, vi } from "vite-plus/test";

import { archiveImageUrl, localFileUrl } from "./archiveImageUrl";

it("shows an archived SVG from a data URL", () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
  for (const path of ["art/logo.svg", "LOGO.SVG"]) {
    expect(archiveImageUrl(path, svg).url).toBe(
      `data:image/svg+xml;base64,${btoa(String.fromCharCode(...svg))}`,
    );
  }
  const png = archiveImageUrl("art/logo.png", new Uint8Array([137, 80, 78, 71]));
  expect(png.url).toMatch(/^blob:/);
  png.revoke();
});

it.each([
  { name: "UTF-8", bytes: new TextEncoder().encode("<p>é</p>"), type: "text/html;charset=utf-8" },
  {
    name: "declared ISO-2022-JP, which is also valid UTF-8",
    bytes: new TextEncoder().encode("<meta charset=iso-2022-jp><p>\x1b$BF|K\\8l\x1b(B</p>"),
    type: "text/html",
  },
  { name: "legacy", bytes: new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]), type: "text/html" },
])("labels only undeclared UTF-8 HTML as UTF-8: $name", async ({ bytes, type }) => {
  using createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  await localFileUrl(new Blob([bytes], { type: "text/html" }), "page.html");
  expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type }));
});
