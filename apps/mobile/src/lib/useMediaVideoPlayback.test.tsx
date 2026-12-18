import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { setAudioModeAsync } from "expo-audio";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

type NativePlaybackEvent = { identifier: string; isPlaying: boolean };

const mocks = vi.hoisted(() => ({
  focused: true,
  connected: true,
  appState: "active" as AppStateStatus,
  appStateListeners: new Set<(state: AppStateStatus) => void>(),
  players: [] as ReturnType<typeof createPlayer>[],
  expiresAt: 0,
  refresh: vi.fn<() => Promise<string | null>>(),
  playable:
    vi.fn<
      (
        env: EnvironmentId,
        resource: { path: string },
        options: { force: boolean },
      ) => Promise<{ url: string; fromCache: boolean }>
    >(),
  present:
    vi.fn<(uri: string, title: string, source: string, identifier: string) => Promise<void>>(),
  playbackListeners: new Set<(event: NativePlaybackEvent) => void>(),
  dismiss: vi.fn<() => Promise<void>>(),
  alert: vi.fn(),
  replace: vi.fn<() => Promise<"loading" | "readyToPlay">>(),
  thumbnail: vi.fn<(key: string, source: unknown, signal: AbortSignal) => Promise<null>>(),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => mocks.focused,
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => {} }),
}));
vi.mock("react-native", () => ({
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: "ios" },
  StyleSheet: { absoluteFill: {} },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
  AppState: {
    get currentState() {
      return mocks.appState;
    },
    addEventListener: (_event: string, listener: (state: AppStateStatus) => void) => {
      mocks.appStateListeners.add(listener);
      return { remove: () => mocks.appStateListeners.delete(listener) };
    },
  },
}));
vi.mock("expo", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    requireOptionalNativeModule: () => null,
    requireNativeModule: () => ({
      presentVideo: mocks.present,
      dismissVideo: mocks.dismiss,
      addListener(event: string, listener: (event: NativePlaybackEvent) => void) {
        if (event === "videoPlaybackChange") mocks.playbackListeners.add(listener);
        return { remove: () => mocks.playbackListeners.delete(listener) };
      },
    }),
    useEvent: (player: ReturnType<typeof createPlayer>, event: string, initial: unknown) => {
      const playing = useSyncExternalStore(player.subscribe, () => player.playing);
      const status = useSyncExternalStore(player.subscribe, () => player.status);
      if (event === "statusChange") return { status };
      return event === "playingChange" ? { isPlaying: playing } : initial;
    },
  };
});
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));
vi.mock("expo-video", async () => {
  const { useState } = await import("react");
  return {
    useVideoPlayer: (
      _source: unknown,
      initialize: (player: ReturnType<typeof createPlayer>) => void,
    ) =>
      useState(() => {
        const player = createPlayer();
        initialize(player);
        mocks.players.push(player);
        return player;
      })[0],
    VideoView: (props: { onFullscreenEnter: () => void; onFullscreenExit: () => void }) => (
      <div aria-label="Video">
        <button aria-label="Enter fullscreen" onClick={props.onFullscreenEnter} />
        <button aria-label="Exit fullscreen" onClick={props.onFullscreenExit} />
      </div>
    ),
  };
});
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: vi.fn() },
  setAudioModeAsync: vi.fn().mockResolvedValue(undefined),
  setIsAudioActiveAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../components/MediaActionsMenu", () => ({
  MediaActionsMenu: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../state/mediaActions", () => ({
  useMediaActions: () => ({ actions: [], sharing: false }),
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("../state/presentation", () => ({ useEnvironmentPresentation: vi.fn() }));
vi.mock("../state/projectClones", () => ({ environmentProjectCloneListAtom: vi.fn() }));
vi.mock("../state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/assets")>()),
  useAssetUrlState: () => ({
    _tag: "Success",
    url: "https://media.example/clip.mp4",
    expiresAt: mocks.expiresAt,
  }),
  useRefreshAssetUrl: () => mocks.refresh,
  getPlayableAssetUrl: mocks.playable,
  refreshAssetUrl: mocks.refresh,
}));
vi.mock("../state/session", () => ({
  usePreparedConnection: () => ({ _tag: mocks.connected ? "Some" : "None" }),
}));
vi.mock("../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("./localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("./videoThumbnails", () => ({
  cachedVideoThumbnail: () => null,
  loadVideoThumbnail: mocks.thumbnail,
}));
vi.mock("../components/ui/FilePreviewGallery", () => ({
  useFilePreviewGallery: () => (value: unknown) => value,
}));
vi.mock("../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../features/threads/ThreadMarkdownImage", () => ({ ThreadMarkdownImageView: () => null }));

import {
  ThreadMarkdownVideo,
  ThreadMediaVisibleContext,
} from "../features/threads/ThreadMarkdownVideo";
import {
  PullRequestMedia,
  PullRequestMediaContext,
  PullRequestMediaVisibleContext,
} from "../features/pull-requests/PullRequestMedia";
import { MediaVideoPlayer } from "../components/MediaVideoPlayer";
import { VideoPreviewModal } from "../components/ui/VideoPreviewModal";
import {
  acquireAudioSession,
  activateAudioSession,
  isAudioSessionOwner,
  releaseAudioSession,
} from "./audioSession";

function createPlayer() {
  let playing = false;
  let requested = false;
  let status = "idle";
  const listeners = new Set<() => void>();
  const playingListeners = new Set<(event: { isPlaying: boolean }) => void>();
  const requestedListeners = new Set<(event: { isPlaybackRequested: boolean }) => void>();
  const statusListeners = new Set<(event: { status: string }) => void>();
  const setRequested = (next: boolean) => {
    if (requested === next) return;
    requested = next;
    for (const listener of requestedListeners) listener({ isPlaybackRequested: next });
  };
  const setStatus = (next: string) => {
    status = next;
    if (status === "error") setRequested(false);
    for (const listener of listeners) listener();
    for (const listener of statusListeners) listener({ status });
  };
  const setPlaying = (next: boolean) => {
    playing = next;
    for (const listener of listeners) listener();
    for (const listener of playingListeners) listener({ isPlaying: next });
  };
  const player = {
    currentTime: 0,
    get status() {
      return status;
    },
    get statusListenerCount() {
      return statusListeners.size;
    },
    fail() {
      setStatus("error");
      setPlaying(false);
    },
    get playing() {
      return playing;
    },
    play: vi.fn(() => {
      setRequested(true);
      setPlaying(status === "readyToPlay");
    }),
    pause: vi.fn(() => {
      setRequested(false);
      setPlaying(false);
    }),
    replaceAsync: vi.fn(async () => {
      player.currentTime = 0;
      setStatus("loading");
      setPlaying(false);
      setStatus(await mocks.replace());
    }),
    addListener(
      event: string,
      listener: (
        event: { isPlaying: boolean } | { isPlaybackRequested: boolean } | { status: string },
      ) => void,
    ) {
      if (event === "playingChange") playingListeners.add(listener);
      if (event === "playbackRequestedChange") requestedListeners.add(listener);
      if (event === "statusChange") statusListeners.add(listener);
      return {
        remove() {
          playingListeners.delete(listener);
          requestedListeners.delete(listener);
          statusListeners.delete(listener);
        },
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return player;
}

function setup(kind: "thread" | "PR" | "files", compact = false) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.focused = true;
  mocks.connected = true;
  mocks.appState = "active";
  mocks.players = [];
  mocks.appStateListeners.clear();
  mocks.playbackListeners.clear();
  mocks.expiresAt = Number.MAX_SAFE_INTEGER;
  mocks.refresh.mockReset().mockResolvedValue("https://media.example/new.mp4");
  mocks.replace.mockReset().mockResolvedValue("readyToPlay");
  mocks.alert.mockReset();
  mocks.present.mockReset().mockResolvedValue();
  mocks.dismiss.mockReset().mockResolvedValue();
  mocks.playable.mockReset().mockImplementation(async (_, resource, { force }) => ({
    url: `https://media.example/${resource.path}${force ? "?fresh" : ""}`,
    fromCache: !force,
  }));
  mocks.thumbnail.mockReset().mockResolvedValue(null);
  const container = document.createElement("div");
  const root = createRoot(container);
  // Configured like the app's registry: the React default keeps unmounted atoms for 400ms,
  // which would hold thumbnail loads open across renders and tests.
  const registry = AtomRegistry.make();
  const environmentId = EnvironmentId.make("test");
  return {
    container,
    renderPreview(path: string, onRequestClose: () => void) {
      return act(async () =>
        root.render(
          <VideoPreviewModal
            source={{
              type: "media",
              name: "clip.mp4",
              mimeType: "video/mp4",
              environmentId,
              resource: { _tag: "draft-workspace-file", cwd: "/repo", path },
            }}
            onRequestClose={onRequestClose}
          />,
        ),
      );
    },
    videoPlaybackChange(isPlaying: boolean) {
      const identifier = mocks.present.mock.lastCall![3];
      for (const listener of mocks.playbackListeners) listener({ identifier, isPlaying });
    },
    render(visible = true, resolvePlaybackUri: () => Promise<string | null> = mocks.refresh) {
      if (kind === "files") mocks.focused = visible;
      act(() =>
        root.render(
          <RegistryContext.Provider value={registry}>
            {kind === "files" ? (
              <MediaVideoPlayer
                name="clip.mp4"
                thumbnailKey="workspace-video:test"
                uri="https://media.example/clip.mp4"
                fitToVideo
                visible={visible}
                resolvePlaybackUri={resolvePlaybackUri}
              />
            ) : kind === "thread" ? (
              <ThreadMediaVisibleContext value={visible}>
                <ThreadMarkdownVideo
                  source={{
                    type: "media",
                    name: "clip.mp4",
                    mimeType: "video/mp4",
                    environmentId,
                    resource: {
                      _tag: "github-media",
                      cwd: "/project",
                      url: "https://github.com/user-attachments/assets/video",
                    },
                  }}
                />
              </ThreadMediaVisibleContext>
            ) : (
              <PullRequestMediaContext value={{ environmentId, cwd: "/project" }}>
                <PullRequestMediaVisibleContext value={visible}>
                  <PullRequestMedia
                    url="https://github.com/user-attachments/assets/video"
                    kind="video"
                    compact={compact}
                  />
                </PullRequestMediaVisibleContext>
              </PullRequestMediaContext>
            )}
          </RegistryContext.Provider>,
        ),
      );
    },
    async open() {
      const button = container.querySelector("button");
      expect(button).not.toBeNull();
      await act(async () => button!.click());
      expect(mocks.players).toHaveLength(1);
      return mocks.players[0]!;
    },
    fullscreen(open: boolean) {
      const button = container.querySelector<HTMLButtonElement>(
        `[aria-label="${open ? "Enter" : "Exit"} fullscreen"]`,
      );
      expect(button).not.toBeNull();
      act(() => button!.click());
    },
    appState(state: AppStateStatus) {
      mocks.appState = state;
      act(() => {
        for (const listener of mocks.appStateListeners) listener(state);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it.each(["thread"] as const)(
  "retains the %s player and position while hidden and requires deliberate resume",
  async (kind) => {
    using screen = setup(kind);
    screen.render();
    const player = await screen.open();
    expect(player.playing).toBe(true);
    expect(mocks.refresh).not.toHaveBeenCalled();
    player.currentTime = 37;
    screen.render(false);
    expect(player.playing).toBe(false);
    screen.render(true);
    expect(mocks.players).toEqual([player]);
    expect(player.replaceAsync).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(37);
    expect(player.playing).toBe(false);
  },
);

it("renews a signed URL with only five minutes left before handing it to Expo", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(0);
  using screen = setup("thread");
  mocks.expiresAt = 300_000;
  screen.render();
  const player = await screen.open();
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(player.replaceAsync).toHaveBeenCalledExactlyOnceWith({
    uri: "https://media.example/new.mp4",
    contentType: "progressive",
  });
  expect(player.playing).toBe(true);
});

it("recovers from a cached startup error after Expo accepts the source but before it is ready", async () => {
  using screen = setup("thread");
  mocks.replace.mockResolvedValueOnce("loading");
  screen.render();
  const player = await screen.open();
  await act(async () => player.fail());
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(player.replaceAsync).toHaveBeenLastCalledWith({
    uri: "https://media.example/new.mp4",
    contentType: "progressive",
  });
  expect(player.playing).toBe(true);
});

it("keeps a deliberate native pause while recovering a buffering cached video", async () => {
  using screen = setup("thread");
  mocks.replace.mockResolvedValueOnce("loading");
  screen.render();
  const player = await screen.open();
  expect(player.status).toBe("loading");
  act(() => player.pause());
  await act(async () => player.fail());
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(player.status).toBe("readyToPlay");
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.playing).toBe(false);
});

it("uses the latest route's resolver when the cached inline video fails after a reconnect", async () => {
  using screen = setup("files");
  mocks.replace.mockResolvedValueOnce("loading");
  screen.render();
  const player = await screen.open();
  screen.render(true, async () => "https://next.test/signed/clip.mp4");
  await act(async () => player.fail());
  expect(player.replaceAsync).toHaveBeenLastCalledWith({
    uri: "https://next.test/signed/clip.mp4",
    contentType: "progressive",
  });
  expect(player.playing).toBe(true);
});

it("removes the startup listener on unmount even if audio activation is queued", async () => {
  const pending = Promise.withResolvers<void>();
  vi.mocked(setAudioModeAsync).mockReturnValueOnce(pending.promise);
  const older = acquireAudioSession("playback");
  const activation = activateAudioSession(older);
  try {
    {
      using screen = setup("thread");
      mocks.replace.mockResolvedValueOnce("loading");
      screen.render();
      const player = await screen.open();
      expect(player.play).not.toHaveBeenCalled();
    }
    expect(mocks.players[0]!.statusListenerCount).toBe(0);
  } finally {
    pending.resolve();
    await activation;
    await releaseAudioSession(older);
  }
});

it("stops after one automatic renewal when the cached load rejects and the new file fails", async () => {
  using screen = setup("thread");
  mocks.replace.mockRejectedValueOnce(new Error("File replaced")).mockResolvedValueOnce("loading");
  screen.render();
  const player = await screen.open();
  await act(async () => player.fail());
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(player.replaceAsync).toHaveBeenCalledTimes(2);
  expect(player.playing).toBe(false);
  expect(screen.container.querySelector('[aria-label="Retry video"]')).not.toBeNull();
});

it("keeps a deliberate pause and the playhead when playback fails after startup", async () => {
  using screen = setup("thread");
  screen.render();
  const player = await screen.open();
  expect(player.status).toBe("readyToPlay");
  expect(player.playing).toBe(true);
  player.currentTime = 37;
  act(() => player.pause());
  await act(async () => player.fail());
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(player.replaceAsync).toHaveBeenCalledTimes(1);
  expect(player.play).toHaveBeenCalledTimes(1);
  expect(player.playing).toBe(false);
  expect(player.currentTime).toBe(37);
  expect(screen.container.querySelector('[aria-label="Retry video"]')).not.toBeNull();
});

it("does not resume an interrupted Play when the cached load fails after returning", async () => {
  using screen = setup("thread");
  const pending = Promise.withResolvers<"readyToPlay">();
  mocks.replace.mockReturnValueOnce(pending.promise);
  screen.render();
  const player = await screen.open();
  screen.appState("background");
  screen.appState("active");
  await act(async () => pending.reject(new Error("File replaced")));
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(player.status).toBe("readyToPlay");
  expect(player.play).not.toHaveBeenCalled();
  expect(player.playing).toBe(false);
});

it("does not take back audio when another player interrupts a buffering inline video", async () => {
  using screen = setup("thread");
  mocks.replace.mockResolvedValueOnce("loading");
  screen.render();
  const player = await screen.open();
  const newer = await act(async () => acquireAudioSession("playback"));
  try {
    await act(async () => player.fail());
    expect(isAudioSessionOwner(newer)).toBe(true);
    expect(player.playing).toBe(false);
  } finally {
    await releaseAudioSession(newer);
  }
});

it.each(["source replacement", "URL renewal"])(
  "does not take back audio acquired by another owner during inline %s",
  async (phase) => {
    using screen = setup("thread");
    const pending = Promise.withResolvers<void>();
    if (phase === "source replacement") {
      mocks.replace.mockReturnValueOnce(pending.promise.then(() => "readyToPlay" as const));
    } else {
      mocks.replace.mockResolvedValueOnce("loading");
      mocks.refresh.mockReturnValueOnce(
        pending.promise.then(() => "https://media.example/new.mp4"),
      );
    }
    screen.render();
    const player = await screen.open();
    if (phase === "URL renewal") {
      await act(async () => player.fail());
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    }
    const newer = acquireAudioSession("playback");
    try {
      await act(async () => pending.resolve());
      expect(player.status).toBe("readyToPlay");
      expect(isAudioSessionOwner(newer)).toBe(true);
      expect(player.playing).toBe(false);
    } finally {
      await releaseAudioSession(newer);
    }
  },
);

it("drops a late same-name preview and retries only the replacement's cached URL", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const first = Promise.withResolvers<{ url: string; fromCache: boolean }>();
  mocks.present.mockRejectedValueOnce(new Error("File replaced"));
  mocks.playable.mockReturnValueOnce(first.promise);
  await screen.renderPreview("a/clip.mp4", close);
  await screen.renderPreview("b/clip.mp4", close);
  await act(async () => {
    first.resolve({ url: "https://media.example/a", fromCache: true });
  });
  expect(mocks.present.mock.calls.map(([url]) => url)).toEqual([
    "https://media.example/b/clip.mp4",
    "https://media.example/b/clip.mp4?fresh",
  ]);
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("waits for native dismissal to finish before opening the next same-name preview", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const dismissed = Promise.withResolvers<void>();
  mocks.present.mockReturnValueOnce(dismissed.promise);
  await screen.renderPreview("a/clip.mp4", close);
  await screen.renderPreview("b/clip.mp4", close);
  expect(mocks.dismiss).toHaveBeenCalledTimes(1);
  const presentationsBeforeDismissal = mocks.present.mock.calls.length;
  await act(async () => dismissed.resolve());
  expect(presentationsBeforeDismissal).toBe(1);
  expect(mocks.present.mock.calls.map(([url]) => url)).toEqual([
    "https://media.example/a/clip.mp4",
    "https://media.example/b/clip.mp4",
  ]);
  expect(mocks.playable).toHaveBeenCalledTimes(2);
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("does not renew a cached URL when UIKit cannot present the preview", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  mocks.present.mockRejectedValueOnce(new Error("The video preview is no longer available."));
  await screen.renderPreview("a/clip.mp4", close);
  expect(mocks.playable).toHaveBeenCalledTimes(1);
  expect(mocks.present).toHaveBeenCalledTimes(1);
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("retries a cached native preview when AVKit reports a pause before startup fails", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const dismissed = Promise.withResolvers<void>();
  mocks.present.mockReturnValueOnce(dismissed.promise);
  await screen.renderPreview("a/clip.mp4", close);
  screen.videoPlaybackChange(false);
  await act(async () => dismissed.reject(new Error("File replaced")));
  expect(mocks.present.mock.calls.map(([url]) => url)).toEqual([
    "https://media.example/a/clip.mp4",
    "https://media.example/a/clip.mp4?fresh",
  ]);
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
});

it("does not reopen a cached native preview after playback and a deliberate pause", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const dismissed = Promise.withResolvers<void>();
  mocks.present.mockReturnValueOnce(dismissed.promise);
  await screen.renderPreview("a/clip.mp4", close);
  screen.videoPlaybackChange(true);
  screen.videoPlaybackChange(false);
  await act(async () => dismissed.reject(new Error("Playback failed")));
  expect(mocks.present).toHaveBeenCalledTimes(1);
  expect(mocks.playable).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it.each(["initial load", "URL renewal"])(
  "does not present over a newer audio owner during native %s",
  async (phase) => {
    using screen = setup("thread");
    const close = vi.fn();
    const pending = Promise.withResolvers<{ url: string; fromCache: boolean }>();
    if (phase === "URL renewal") {
      mocks.playable.mockResolvedValueOnce({ url: "https://media.example/old", fromCache: true });
      mocks.present.mockRejectedValueOnce(new Error("File replaced"));
    }
    mocks.playable.mockReturnValueOnce(pending.promise);
    await screen.renderPreview("a/clip.mp4", close);
    expect(mocks.playable).toHaveBeenCalledTimes(phase === "URL renewal" ? 2 : 1);
    const newer = acquireAudioSession("playback");
    try {
      await act(async () =>
        pending.resolve({ url: "https://media.example/new", fromCache: false }),
      );
      expect(mocks.present).toHaveBeenCalledTimes(phase === "URL renewal" ? 1 : 0);
      expect(isAudioSessionOwner(newer)).toBe(true);
      expect(mocks.alert).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await releaseAudioSession(newer);
    }
  },
);

it("reports a disconnect during renewal without requesting a second signature", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const dismissed = Promise.withResolvers<void>();
  mocks.present.mockReturnValueOnce(dismissed.promise);
  await screen.renderPreview("a/clip.mp4", close);
  mocks.connected = false;
  mocks.playable.mockRejectedValueOnce(new Error("Disconnected"));
  await screen.renderPreview("a/clip.mp4", close);
  await act(async () => dismissed.reject(new Error("File replaced")));
  expect(mocks.playable).toHaveBeenCalledTimes(2);
  expect(mocks.refresh).not.toHaveBeenCalled();
  expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(
    "Could not open video",
    "Reconnect to this environment and open the video again.",
  );
  expect(close).toHaveBeenCalledTimes(1);
});

it("leaves the newer audio owner alone when an interrupted native preview fails", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const dismissed = Promise.withResolvers<void>();
  mocks.present.mockReturnValueOnce(dismissed.promise);
  await screen.renderPreview("a/clip.mp4", close);
  const newer = acquireAudioSession("playback");
  try {
    expect(mocks.dismiss).toHaveBeenCalledTimes(1);
    await act(async () => dismissed.reject(new Error("File replaced")));
    expect(isAudioSessionOwner(newer)).toBe(true);
    expect(mocks.playable).toHaveBeenCalledTimes(1);
    expect(mocks.present).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await releaseAudioSession(newer);
  }
});

it("pauses on screen blur and app inactivity without resuming on return", async () => {
  using screen = setup("thread");
  screen.render();
  const player = await screen.open();
  for (const reason of ["blur", "inactive", "background"] as const) {
    act(() => player.play());
    player.currentTime = 37;
    if (reason === "blur") {
      mocks.focused = false;
      screen.render();
    } else screen.appState(reason);
    expect(player.playing, reason).toBe(false);
    mocks.focused = true;
    screen.appState("active");
    screen.render();
    expect(player.playing, reason).toBe(false);
    expect(player.currentTime).toBe(37);
  }
  expect(player.replaceAsync).toHaveBeenCalledTimes(1);
});
