import { StrictMode } from "react";
import { describe, expect, it } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render, stubGlobal, type Screen } from "../../../test/render";
import { MediaVideoPlayer } from "./MediaVideoPlayer";

// The observer never reports the video as visible, so it keeps preload="none" and never
// requests these fake URLs; the test fires the media events itself.
class HiddenIntersectionObserver {
  observe() {}
  disconnect() {}
}

function expectVideoSrc(screen: Screen, src: string) {
  return expect.element(screen.getByLabelText("clip")).toHaveAttribute("src", src);
}

async function loadMetadata(screen: Screen) {
  await act(() => {
    screen.getByLabelText("clip").element().dispatchEvent(new Event("loadedmetadata"));
  });
}

describe("MediaVideoPlayer", () => {
  it("cancels the metadata request when the player closes", async () => {
    const session = cdp();
    // Fetch.enable can reply before interception reaches the test frame, and on a busy runner
    // CDP events arrive later than waitFor's 1s, so hold the request open and await the events.
    const sent = Promise.withResolvers<string>();
    const canceled = new Map<string, PromiseWithResolvers<void>>();
    const cancellation = (requestId: string) => {
      const pending = canceled.get(requestId) ?? Promise.withResolvers<void>();
      canceled.set(requestId, pending);
      return pending;
    };
    const onSent = (event: { requestId: string; request: { url: string } }) => {
      if (event.request.url.includes("/__test-pending/video.mp4")) sent.resolve(event.requestId);
    };
    const onFailed = (event: { requestId: string; canceled?: boolean }) => {
      if (event.canceled) cancellation(event.requestId).resolve();
    };
    session.on("Network.requestWillBeSent", onSent);
    session.on("Network.loadingFailed", onFailed);
    await session.send("Network.enable");
    try {
      await using screen = await render(
        <StrictMode>
          <MediaVideoPlayer src="/__test-pending/video.mp4" label="clip" preload="metadata" />
        </StrictMode>,
      );
      const requestId = await sent.promise;
      await expectVideoSrc(screen, "/__test-pending/video.mp4");
      await screen.unmount();
      await cancellation(requestId).promise;
    } finally {
      session.off("Network.requestWillBeSent", onSent);
      session.off("Network.loadingFailed", onFailed);
      await session.send("Network.disable");
    }
  });

  it("keeps a loaded paused video when only its URL is re-signed", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(
      <MediaVideoPlayer src="/asset/first/clip.mp4" label="clip" revision="file-1" />,
    );
    await loadMetadata(screen);

    await screen.rerender(
      <MediaVideoPlayer src="/asset/renewed/clip.mp4" label="clip" revision="file-1" />,
    );
    await expectVideoSrc(screen, "/asset/first/clip.mp4");

    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");

    // A second re-sign while the changed file is still loading must not restart that load.
    await screen.rerender(
      <MediaVideoPlayer src="/asset/changed-renewed/clip.mp4" label="clip" revision="file-2" />,
    );
    await expectVideoSrc(screen, "/asset/changed/clip.mp4");
  });

  it("keeps playing a loaded copy when buffering after its URL is re-signed", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    const player = (token: string) => (
      <MediaVideoPlayer
        src={`/__test-pending/${token}/original.mp4`}
        playback={{ url: `/__test-pending/${token}/playback.mp4`, ready: true }}
        label="clip"
        revision="file-1"
        preload="metadata"
      />
    );
    await using screen = await render(player("first"));
    await loadMetadata(screen);
    await screen.rerender(player("renewed"));

    const video = screen.getByLabelText("clip").element() as HTMLVideoElement;
    Object.defineProperty(video, "paused", { value: false });
    await act(() => {
      video.dispatchEvent(new Event("play"));
    });
    await act(() => {
      video.dispatchEvent(new Event("waiting"));
    });
    await expectVideoSrc(screen, "/__test-pending/first/playback.mp4?t3-save-original");
  });

  it("keeps its place when buffering switches to the smaller copy and back", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    const copyReady = Promise.withResolvers<Response>();
    using _fetch = stubGlobal("fetch", () => copyReady.promise);
    await using screen = await render(
      <MediaVideoPlayer
        src="/__test-pending/original.mp4"
        playback={{ url: "/__test-pending/playback.mp4", ready: false }}
        label="clip"
        revision="file-1"
        preload="metadata"
      />,
    );
    const video = screen.getByLabelText("clip").element() as HTMLVideoElement;
    // Browsers refuse to start sound without a click.
    video.muted = true;
    video.currentTime = 12;
    video.playbackRate = 1.5;
    // The host never answers, so the browser itself reports that playback is waiting.
    const stalled = new Promise((resolve) => {
      video.addEventListener("waiting", resolve, { once: true });
    });
    await act(async () => {
      video.play().catch(() => undefined);
      await stalled;
    });
    await expectVideoSrc(screen, "/__test-pending/original.mp4");
    // Moving on while still waiting does not report waiting again.
    await act(() => {
      video.currentTime = 20;
      video.dispatchEvent(new Event("seeking"));
    });

    await act(() => copyReady.resolve(new Response(null, { status: 200 })));
    await expectVideoSrc(screen, "/__test-pending/playback.mp4?t3-save-original");

    // The copy can disappear before it loads, even after the user pressed play again.
    await act(() => {
      video.dispatchEvent(new Event("play"));
      video.dispatchEvent(new Event("waiting"));
    });
    await act(() => {
      video.dispatchEvent(new Event("error"));
    });
    await expectVideoSrc(screen, "/__test-pending/original.mp4");
    await loadMetadata(screen);
    expect(video).toMatchObject({ currentTime: 20, playbackRate: 1.5, paused: false });
  });
});
