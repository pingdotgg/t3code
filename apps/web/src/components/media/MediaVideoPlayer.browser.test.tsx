import type { DesktopVideoCast, VideoCastCommand, VideoCastEvent } from "@t3tools/contracts/ipc";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render, stubGlobal, type Screen } from "../../../test/render";
import { MediaVideoPlayer } from "./MediaVideoPlayer";
import { DesktopCast, type CastPlayer } from "./VideoCastButton";

// The observer never reports the video as visible, so it keeps preload="none" and never
// requests these fake URLs; the test fires the media events itself.
class HiddenIntersectionObserver {
  observe() {}
  unobserve() {}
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
  it("cancels preparation before loading a TV and restores the local position", async () => {
    const commands: VideoCastCommand[] = [];
    let emit: ((event: VideoCastEvent) => void) | undefined;
    const bridge: DesktopVideoCast = {
      listen(_id, receive) {
        emit = receive;
        return () => {
          emit = undefined;
        };
      },
      async send(_id, command) {
        commands.push(command);
        if (command.type === "search") {
          emit?.({ type: "receiver", id: "tv", name: "Kitchen TV" });
          emit?.({ type: "scanned" });
        }
        return true;
      },
    };
    const resume = vi.fn();
    const stopped = vi.fn();
    const open: CastPlayer["open"] = (signal, progress) =>
      new Promise((resolve) => {
        progress(0.45, 4);
        signal.addEventListener(
          "abort",
          () => {
            stopped();
            resolve({ mime: "video/mp4", size: 112000, time: 4, read: vi.fn() });
          },
          { once: true },
        );
      });
    await using screen = await render(
      <DesktopCast bridge={bridge} player={{ open, pauseLocal: () => resume }} />,
    );
    await screen.getByRole("button", { name: "Cast to TV" }).click();
    await userEvent.click(page.getByRole("button", { name: "Kitchen TV" }));
    await expect.element(page.getByRole("progressbar")).toHaveAttribute("value", "45");
    await userEvent.click(page.getByRole("button", { name: "Stop casting" }));
    expect(stopped).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledWith(4);
    expect(commands.map((command) => command.type)).toEqual(["search", "stop"]);
  });

  it("casts only the chosen video and releases desktop playback when its preview closes", async () => {
    const commands: VideoCastCommand[] = [];
    let emit: ((event: VideoCastEvent) => void) | undefined;
    const videoCast: DesktopVideoCast = {
      listen(_id, receive) {
        emit = receive;
        return () => {
          emit = undefined;
        };
      },
      async send(_id, command) {
        commands.push(command);
        if (command.type === "search") {
          emit?.({ type: "receiver", id: "tv", name: "Living room" });
          emit?.({ type: "scanned" });
        }
        if (command.type === "start") {
          emit?.({ type: "read", id: 1, offset: 1, length: 2 });
          emit?.({ type: "status", state: "PLAYING", time: 2, duration: 10 });
        }
        if (command.type === "pause")
          emit?.({ type: "status", state: "PAUSED", time: 4, duration: 10 });
        return true;
      },
    };
    using _desktop = stubGlobal("desktopBridge", { videoCast });
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(
      <MediaVideoPlayer
        src="/clip.mp4"
        label="clip"
        castSource={{ kind: "video", name: "clip.mp4", src: "data:video/mp4;base64,AQIDBA==" }}
      />,
    );
    expect(commands).toEqual([]);
    const click = (name: string) =>
      userEvent.click(page.getByRole("button", { name, exact: true }));
    await click("Cast to TV");
    expect(commands).toEqual([{ type: "search" }]);
    await click("Living room");
    await expect.element(page.getByRole("slider", { name: "Seek on TV" })).toBeVisible();
    await expect
      .poll(() => commands.at(-1))
      .toEqual({ type: "chunk", id: 1, bytes: new Uint8Array([2, 3]) });
    expect(commands[1]).toEqual({
      type: "start",
      device: "tv",
      size: 4,
      mime: "video/mp4",
      time: 0,
    });
    await click("Pause");
    await click("Close");
    expect(commands.at(-1)).toEqual({ type: "pause" });
    await click("Casting to Living room");
    await click("Play");
    expect(commands.at(-1)).toEqual({ type: "play" });
    await screen.unmount();
    expect(commands.at(-1)).toEqual({ type: "stop" });
    expect(emit).toBeUndefined();
  });

  it("hides casting when the desktop bridge is unavailable", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    using _desktop = stubGlobal("desktopBridge", undefined);
    await using screen = await render(<MediaVideoPlayer src="/clip.mp4" label="clip" />);
    await expect
      .element(screen.getByRole("button", { name: "Cast to TV" }))
      .not.toBeInTheDocument();
  });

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

  it("pauses a picture-in-picture video only once nothing shows it", async () => {
    using _observer = stubGlobal("IntersectionObserver", HiddenIntersectionObserver);
    await using screen = await render(<MediaVideoPlayer src="/clip.mp4" label="clip" />);
    const video = screen.getByLabelText("clip").element() as HTMLVideoElement;
    using _timers = fakeTimers();
    using pause = vi.spyOn(video, "pause");
    using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    using shown = vi.spyOn(document, "pictureInPictureElement", "get").mockReturnValue(video);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(pause).not.toHaveBeenCalled();

    // "Back to tab": Chromium sends the leave event while the tab still counts as hidden.
    shown.mockReturnValue(null);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    hidden.mockReturnValue(false);
    vi.runAllTimers();
    expect(pause).not.toHaveBeenCalled();

    hidden.mockReturnValue(true);
    video.dispatchEvent(new Event("leavepictureinpicture"));
    vi.runAllTimers();
    expect(pause).toHaveBeenCalledOnce();
  });
});
