import { expect, it } from "vite-plus/test";

import { sanitizeDocumentHtml } from "./officePreviewFrames.ts";

it("a notebook output styled display:none stays hidden, its other styles dropped, as apps/web (#65115)", () => {
  const html = sanitizeDocumentHtml(
    `<div hidden>Parameters</div><div style="display:none">xarray.Dataset</div><p style="color:red">After</p>`,
  );
  const doc = new DOMParser().parseFromString(html, "text/html");
  expect([...doc.querySelectorAll("[hidden]")].map((element) => element.textContent)).toEqual([
    "Parameters",
    "xarray.Dataset",
  ]);
  expect(doc.querySelector("[style]")).toBeNull();
});
