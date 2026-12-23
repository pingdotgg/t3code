import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";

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

it("keeps the original GIF bytes in copied markup", async () => {
  const source = "R0lGODlhAQABAIAAAAAAAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==";
  const gif = new Blob([Uint8Array.from(atob(source), (char) => char.charCodeAt(0))]);

  const html = await (await mediaBlobToHtml(gif)).text();

  expect(html).toBe(`<img src="data:image/gif;base64,${source}">`);
});
