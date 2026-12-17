self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin === location.origin && url.pathname === "/room-video/media")
    event.respondWith(stream(event, url));
});
async function stream(event, url) {
  const client = await self.clients.get(event.clientId);
  const size = Number(url.searchParams.get("size"));
  const range = event.request.headers.get("Range");
  const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
  let offset = match ? Number(match[1]) : 0;
  const end = match && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!client || !Number.isSafeInteger(size) || size <= 0 || offset > end || (range && !match))
    return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
  const headers = {
    "Content-Type": url.searchParams.get("type") === "webm" ? "video/webm" : "video/mp4",
    "Content-Length": String(end - offset + 1),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  };
  if (match) headers["Content-Range"] = "bytes " + offset + "-" + end + "/" + size;
  let cancel;
  const body = new ReadableStream({
    pull(controller) {
      const length = Math.min(end - offset + 1, 262144);
      const { port1, port2 } = new MessageChannel();
      return new Promise((resolve) => {
        const timer = setTimeout(() => finish(null), 50000);
        function finish(data) {
          clearTimeout(timer);
          port1.close();
          if (data instanceof ArrayBuffer && data.byteLength === length) {
            controller.enqueue(new Uint8Array(data));
            offset += length;
            if (offset > end) controller.close();
          } else controller.error(new Error("Stream interrupted"));
          resolve();
        }
        cancel = () => {
          clearTimeout(timer);
          port1.close();
          resolve();
        };
        port1.onmessage = (event) => finish(event.data);
        client.postMessage({ offset, length }, [port2]);
      });
    },
    cancel() {
      cancel?.();
    },
  });
  return new Response(body, { status: match ? 206 : 200, headers });
}
