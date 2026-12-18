import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";

type NativePlaybackEvent = { identifier: string; isPlaying: boolean };

const mocks = vi.hoisted(() => ({
  focused: true,
  appState: "active" as AppStateStatus,
  appStateListeners: new Set<(state: AppStateStatus) => void>(),
  players: [] as ReturnType<typeof createPlayer>[],
  refresh: vi.fn<() => Promise<string | null>>(),
  sign: vi.fn<(env: EnvironmentId, resource: { path: string }) => Promise<string | null>>(),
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
  useAssetUrlState: () => ({ _tag: "Success", url: "https://media.example/clip.mp4" }),
  useRefreshAssetUrl: () => mocks.refresh,
  refreshAssetUrl: mocks.sign,
  takeTapPlaybackAssetUrl: () => null,
}));
vi.mock("../state/session", () => ({
  usePreparedConnection: () => ({ _tag: "Some" }),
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
  mocks.appState = "active";
  mocks.players = [];
  mocks.appStateListeners.clear();
  mocks.playbackListeners.clear();
  mocks.refresh.mockReset().mockResolvedValue("https://media.example/new.mp4");
  mocks.replace.mockReset().mockResolvedValue("readyToPlay");
  mocks.alert.mockReset();
  mocks.present.mockReset().mockResolvedValue();
  mocks.dismiss.mockReset().mockResolvedValue();
  mocks.sign
    .mockReset()
    .mockImplementation(async (_, resource) => `https://media.example/${resource.path}`);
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
    // Play signs the path again: it may point at another file than the poster's URL.
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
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

it("drops a late same-name preview once a newer one is chosen", async () => {
  using screen = setup("thread");
  const close = vi.fn();
  const first = Promise.withResolvers<string | null>();
  mocks.sign.mockReturnValueOnce(first.promise);
  await screen.renderPreview("a/clip.mp4", close);
  await screen.renderPreview("b/clip.mp4", close);
  await act(async () => first.resolve("https://media.example/a/clip.mp4"));
  expect(mocks.present.mock.calls.map(([url]) => url)).toEqual([
    "https://media.example/b/clip.mp4",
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
  expect(mocks.sign).toHaveBeenCalledTimes(2);
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(1);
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
