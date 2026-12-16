import { GUEST_RENDER_ROUTE } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

import { GuestHtmlRender } from "./GuestHtmlRender";

it("keeps a shared report's reserved height until its images load", async () => {
  const sizeChanged = {
    jsonrpc: "2.0",
    method: "ui/notifications/size-changed",
    params: { height: 200 },
  };
  const page = `<img src="${location.origin}/pending-guest-image.png"><script>
    parent.postMessage(${JSON.stringify(sizeChanged)}, "*");
  </script>`;
  const session = cdp();
  const paused = vi.fn<(event: { requestId: string; request: { url: string } }) => void>();
  session.on("Fetch.requestPaused", paused);
  try {
    await session.send("Fetch.enable", {
      patterns: [
        { urlPattern: `*${GUEST_RENDER_ROUTE}*` },
        { urlPattern: "*/pending-guest-image.png" },
      ],
    });
    // Resolve after this dispatch reaches the frame's listener, registered later.
    const measured = Promise.withResolvers<void>();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.params?.height === 200) setTimeout(measured.resolve);
      },
      { signal: listener.signal },
    );
    await using screen = await render(
      <GuestHtmlRender
        itemId="visual"
        shareId="share-1"
        reference={{ attachmentId: "a-1", title: "Chart", height: 600 }}
      />,
    );
    const box = screen.getByTitle("Chart").element().parentElement!;

    await vi.waitFor(() => expect(paused).toHaveBeenCalledOnce());
    await session.send("Fetch.fulfillRequest", {
      requestId: paused.mock.calls[0]![0].requestId,
      responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "text/html" }],
      body: btoa(page),
    });
    await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(2));
    await measured.promise;
    expect(box.style.height).toBe("600px");

    await session.send("Fetch.fulfillRequest", {
      requestId: paused.mock.calls[1]![0].requestId,
      responseCode: 404,
    });
    await vi.waitFor(() => expect(box.style.height).toBe("200px"));
  } finally {
    session.off("Fetch.requestPaused", paused);
    await session.send("Fetch.disable");
  }
});
