// Runs in the page so renderer-owned sources (blob: URLs) and its HTTP cache are reachable.
// Resolves to the GIF bytes, or null as soon as the header shows the image is not a GIF.
(async (src, maxBytes) => {
  const response = await fetch(src, { cache: "force-cache", signal: AbortSignal.timeout(10_000) });
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  let checked = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    chunks.push(value);
    if (length > maxBytes) {
      await reader.cancel();
      return null;
    }
    if (!checked && length >= 6) {
      checked = true;
      const head = new Uint8Array(await new Blob(chunks).slice(0, 6).arrayBuffer());
      const signature = String.fromCharCode(...head);
      if (signature !== "GIF87a" && signature !== "GIF89a") {
        await reader.cancel();
        return null;
      }
    }
  }
  return checked ? await new Blob(chunks).arrayBuffer() : null;
})(__src__, __maxBytes__);
