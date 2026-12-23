import { StrictMode } from "react";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AudioPreview } from "./AudioPreview";

describe("AudioPreview", () => {
  it("changes voice speed without replacing the recording or losing playback position", async () => {
    const samples = new Float32Array(16_000 * 12);
    samples.fill(0.4, 16_000, 48_000);
    const wav = encodeSpeechWav(samples);
    const src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
    try {
      await using screen = await render(
        <AudioPreview
          src={src}
          name="Voice.wav"
          compact
          variant="bubble"
          voice={{ duration: 12, peaks: undefined, remove: undefined }}
        />,
      );
      const seek = screen.getByRole("slider", { name: "Recording playback position" });
      await expect.element(seek).toBeEnabled();
      const audio = screen.container.querySelector("audio")!;
      audio.currentTime = 3;
      for (const [previous, next] of [
        [1, 1.5],
        [1.5, 2],
        [2, 0.5],
        [0.5, 1],
      ] as const) {
        await screen.getByRole("button", { name: `Playback speed: ${previous}×` }).click();
        expect(audio.playbackRate).toBe(next);
        expect(audio.defaultPlaybackRate).toBe(next);
        expect(audio.currentTime).toBeCloseTo(3);
        expect(audio.paused).toBe(true);
        expect(screen.container.querySelector("audio")).toBe(audio);
      }
      await expect.element(screen.getByText("0:09")).toBeVisible();
    } finally {
      URL.revokeObjectURL(src);
    }
  });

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

  it("plays a paused compact audio chip from its renewed signed URL", async () => {
    const original =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    const renewed = `${original}#renewed`;
    const preview = (src: string) => (
      <AudioPreview compact name="clip.wav" src={src} revision="clip-v1" />
    );
    await using screen = await render(preview(original));
    const audio = screen.container.querySelector("audio")!;
    await act(() => audio.dispatchEvent(new Event("loadedmetadata")));
    await screen.rerender(preview(renewed));
    const play = vi.spyOn(audio, "play").mockResolvedValue();
    await screen.getByRole("button", { name: "Play clip.wav" }).click();
    expect(play).toHaveBeenCalledOnce();
    expect(audio.getAttribute("src")).toBe(renewed);
  });
});
