import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { cdp, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AudioPreview } from "./AudioPreview";

describe("AudioPreview", () => {
  it("cancels the metadata request when an audio chip closes", async () => {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-audio.mp3" }] });
      await using screen = await render(
        <StrictMode>
          <AudioPreview src="/pending-audio.mp3" name="pending-audio.mp3" compact />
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

it("seeks through a voice recording in five-second keyboard steps without coarsening pointer scrubbing", async () => {
  const url = URL.createObjectURL(
    new Blob([encodeSpeechWav(new Float32Array(16_000 * 12))], { type: "audio/wav" }),
  );
  try {
    await using screen = await render(
      <AudioPreview
        src={url}
        name="Voice message.wav"
        compact
        voice={{ duration: 12, peaks: undefined, remove: undefined }}
      />,
    );
    const slider = screen.getByRole("slider", { name: "Recording playback position" });
    await expect.element(slider).toBeEnabled();
    const input = slider.element() as HTMLInputElement;
    const audio = screen.container.querySelector("audio")!;
    expect(input.step).toBe("0.01");
    input.focus();
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(audio.currentTime).toBeCloseTo(5, 1));
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await vi.waitFor(() => expect(audio.currentTime).toBeCloseTo(audio.duration, 1));
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(audio.currentTime).toBeCloseTo(7, 1));
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    await vi.waitFor(() => expect(audio.currentTime).toBe(0));
    await userEvent.click(slider, {
      position: { x: input.clientWidth * 0.33, y: input.clientHeight / 2 },
    });
    await vi.waitFor(() => {
      expect(audio.currentTime).toBeGreaterThan(2);
      expect(audio.currentTime).toBeLessThan(5);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
});
