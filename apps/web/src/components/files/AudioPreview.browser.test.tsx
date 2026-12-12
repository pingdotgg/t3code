import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AudioPreview } from "./AudioPreview";

describe("AudioPreview", () => {
  it.each([
    ["the audio preview", false],
    ["an audio chip", true],
  ])("cancels the metadata request when %s closes", async (_label, compact) => {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    const file = `pending-audio-${compact ? "chip" : "preview"}.mp3`;
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: `*/${file}` }] });
      await using screen = await render(
        <StrictMode>
          <AudioPreview src={`/${file}`} name={file} compact={compact} />
        </StrictMode>,
      );
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
      const requestId = paused.mock.calls[0]![0].networkId;
      expect(requestId).toBeDefined();
      await screen.unmount();
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
      );
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });
});
