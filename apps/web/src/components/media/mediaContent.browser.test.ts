import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

import { base64Bytes } from "~/lib/base64";
import { clipboardHtmlGifFile } from "../chat/composerAttachmentFiles";
import { mediaBlobToHtml, readMediaBlob } from "./mediaContent";

it("reports a failed fetch in the language on screen when it fails", async () => {
  await setLocale("en");
  await using _english = { [Symbol.asyncDispose]: () => setLocale("en") };
  const response = Promise.withResolvers<Response>();
  const switched = Promise.withResolvers<void>();
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    void setLocale("de").then(switched.resolve);
    return response.promise;
  });

  const read = readMediaBlob("https://example.com/image.png");
  await switched.promise;
  response.resolve(new Response(null, { status: 404 }));

  await expect(read).rejects.toThrow("Die Datei konnte nicht abgerufen werden (HTTP 404).");
});

it("writes a GIF into copied markup that the composer reads back byte for byte", async () => {
  const source = "R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==";
  // Served under a generic type and named with a quote, as a host file can be.
  const gif = new Blob([base64Bytes(source)], { type: "application/octet-stream" });

  const html = await (await mediaBlobToHtml(gif, 'my "party".gif')).text();
  const still = new File(["png"], "image.png", { type: "image/png" });
  const pasted = clipboardHtmlGifFile(html, [still]);

  expect(pasted?.name).toBe('my "party".gif');
  expect(pasted?.type).toBe("image/gif");
  expect(new Uint8Array(await pasted!.arrayBuffer())).toEqual(base64Bytes(source));
  expect(clipboardHtmlGifFile(`${html}<p>caption</p>`, [still])).toBeNull();
});
