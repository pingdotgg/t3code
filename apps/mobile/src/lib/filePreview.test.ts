import { act, createElement, Fragment, useEffect, useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useWorkspaceFileSave } from "../features/files/useWorkspaceFileSave";
import type { FileChipTarget } from "../features/threads/fileChipMenu";
import { inlineFilePreviewKind, isPdfFile } from "./filePreview";
import { ThreadInlineFilePreview } from "../features/threads/ThreadInlineFilePreview";
import {
  ThreadMediaRetainContext,
  ThreadMediaVisibleContext,
} from "../features/threads/ThreadMarkdownVideo";
import { AudioFilePreview } from "../features/files/AudioFilePreview";
import { MediaVideoPlayer } from "../components/MediaVideoPlayer";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { acquireAudioSession, activateAudioSession, releaseAudioSession } from "./audioSession";
import { ThreadFeed } from "../features/threads/ThreadFeed";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { MarkdownImageRenderer } from "../native/SelectableMarkdownText";
import type { FilePreviewItem, FilePreviewSource } from "../components/ui/FilePreviewModal.types";

const audio = vi.hoisted(() => ({
  status: {
    playing: false,
    isLoaded: false,
    error: null,
    didJustFinish: false,
    currentTime: 0,
    duration: 10,
    isBuffering: false,
  },
  player: {
    play: vi.fn(),
    pause: vi.fn((_deactivateSession?: boolean) => {}),
    release: vi.fn(),
    replace: vi.fn(),
    seekTo: vi.fn(async () => {}),
  },
  refresh: vi.fn<() => Promise<string | null>>(),
  setAudioMode: vi.fn(async (_mode: unknown) => {}),
  setActive: vi.fn(async (_active: boolean) => {}),
  setSessionOwner: vi.fn((_owned: boolean) => {}),
  sessionOwned: false,
  enabled: true,
  played: vi.fn(),
  video: {
    playing: false,
    playbackRequested: false,
    status: "readyToPlay",
    play: vi.fn(),
    pause: vi.fn(),
    replaceAsync: vi.fn(async (_source: unknown) => {}),
    addListener: vi.fn(),
  },
  videoListeners: new Set<(event: { isPlaying: boolean }) => void>(),
  videoStatusListeners: new Set<(event: { status: string }) => void>(),
  videoEndListeners: new Set<() => void>(),
  videoRequestListeners: new Set<(event: { isPlaybackRequested: boolean }) => void>(),
  shareFile: vi.fn<(target: FileChipTarget) => Promise<void>>(),
  createUrl: vi.fn<() => Promise<{ _tag: "Success"; value: { relativeUrl: string } }>>(),
  downloadFile: vi.fn<(...args: unknown[]) => Promise<void>>(),
  focused: true,
  navigate: vi.fn(),
  query: vi.fn(),
}));
vi.mock("../features/read-aloud/ReadAloudButton", () => ({
  ReadAloudButton: () => null,
  useReadAloudHighlight: () => null,
}));
vi.mock("../features/read-aloud/useReadAloudSettings", () => ({
  useReadAloudSettings: () => ({ provider: "off" }),
}));
vi.mock("../features/read-aloud/playback", () => ({
  readAloudController: {
    getSnapshot: () => ({ id: null }),
    subscribe: () => () => {},
    isReading: () => false,
    stop: vi.fn(),
    stopMatching: vi.fn(),
  },
}));
vi.mock("expo-audio", () => ({
  AudioModule: { setAudioSessionOwner: audio.setSessionOwner },
  useAudioPlayer: () => audio.player,
  createAudioPlayer: () => audio.player,
  useAudioPlayerStatus: () => audio.status,
  setAudioModeAsync: audio.setAudioMode,
  setIsAudioActiveAsync: audio.setActive,
}));
vi.mock("@react-navigation/native", () => ({
  createNavigationContainerRef: () => ({ isReady: () => false }),
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: audio.navigate }),
  useRoute: () => ({ name: "Thread", params: {} }),
  useFocusEffect: (callback: () => (() => void) | undefined) =>
    useEffect(() => (audio.focused ? callback() : undefined), [callback, audio.focused]),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "android", select: (values: { android?: unknown }) => values.android },
  StyleSheet: { create: (styles: unknown) => styles },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    addEventListener: () => ({ remove() {} }),
  },
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Pressable: (props: {
    children?: ReactNode;
    onPress: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { busy: boolean };
  }) =>
    createElement(
      "button",
      {
        onClick: props.onPress,
        disabled: props.disabled,
        "aria-label": props.accessibilityLabel,
        "aria-busy": props.accessibilityState?.busy,
      },
      props.children,
    ),
}));
vi.mock("../components/PierreEntryIcon", () => ({ PierreEntryIcon: () => null }));
vi.mock("../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
vi.mock("../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../components/ui/Button", () => ({
  Button: (props: { label: string; onPress(): void; disabled?: boolean }) =>
    createElement("button", { onClick: props.onPress, disabled: props.disabled }, props.label),
}));
vi.mock("expo", () => ({
  requireNativeModule: () => ({ is24HourFormat: () => true }),
  useEvent: (_player: unknown, _event: unknown, initial: unknown) => initial,
  useReleasingSharedObjectWithLifecycle: (
    lifecycle: {
      factory: () => typeof audio.player;
      release: (player: typeof audio.player) => void;
    },
    dependencies: ReadonlyArray<unknown>,
  ) => {
    const player = useMemo(lifecycle.factory, dependencies);
    useEffect(() => () => lifecycle.release(player), [player]);
    return player;
  },
}));
vi.mock("expo-video", () => ({
  useVideoPlayer: () => audio.video,
  VideoView: () => null,
}));
vi.mock("../components/VideoThumbnailImage", () => ({ VideoThumbnailImage: () => null }));
vi.mock("../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../components/MediaActionsMenu", () => ({
  MediaActionsMenu: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../state/mediaActions", () => ({
  useMediaActions: () => ({ sharing: false, actions: [] }),
}));
vi.mock("./videoAudioSession", () => ({
  useMediaAudioSessionHold() {},
  useFullscreenVideoOpen: () => false,
}));
vi.mock("../state/assets", () => ({
  useNewSession() {},
  useRefreshAssetUrl: () => audio.refresh,
  useRefreshAssetUrlSuccess: () => async () => {
    const url = await audio.refresh();
    return url === null ? null : { url };
  },
  useAssetUrlState: () => ({ _tag: "Success", url: "https://example.com/clip.mp4" }),
  useImageAssetUrlState: () => ({ _tag: "Success", url: "https://example.com/clip.mp4" }),
  assetEnvironment: {},
}));
vi.mock("../features/threads/ThreadMarkdownVideo", async (importOriginal) => {
  const { createContext } = await import("react");
  const actual = await importOriginal<typeof import("../features/threads/ThreadMarkdownVideo")>();
  return {
    ...actual,
    ThreadMediaVisibleContext: createContext(true),
    ThreadMarkdownVideo: (props: Parameters<typeof actual.ThreadMarkdownVideo>[0]) =>
      createElement(actual.ThreadMarkdownVideo, { ...props, thumbnailVisible: true }),
  };
});

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: (...args: unknown[]) => audio.query(...args),
}));
vi.mock("../state/projects", () => ({
  projectEnvironment: {
    searchEntries: (input: unknown) => input,
    fileMetadata: (input: unknown) => input,
  },
}));
vi.mock("../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return { serverEnvironment: { configValueAtom: () => noConfig } };
});
vi.mock("../state/session", () => ({
  environmentSession: { preparedConnectionValueAtom: () => null },
  readEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://example.com" } }),
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: { get: () => ({ _tag: "None" }) },
}));
vi.mock("../state/threads", () => ({ environmentThreadShells: {}, threadEnvironment: {} }));
vi.mock("../features/threads/useThreadChipIcons", () => ({ useThreadChipIcons: () => new Map() }));
vi.mock("../features/threads/useLiveThreadLinkLabels", () => ({
  useLiveThreadLinkLabels: (text: string) => text,
}));
vi.mock("../state/entities", () => ({
  useEnvironmentPreviewTunnelOff: () => false,
}));
vi.mock("../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../features/threads/useOpenThreadLink", () => ({ useOpenThreadLink: () => vi.fn() }));
vi.mock("../features/threads/HandoffRequestCard", () => ({ HandoffRequestCard: () => null }));
vi.mock("../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: null }),
}));
vi.mock("../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => audio.createUrl }));
vi.mock("../state/use-atom-command", () => ({}));
vi.mock("../state/v2-item-support", () => ({}));
vi.mock("../native/SelectableMarkdownText", () => ({
  SelectableMarkdownText: (props: {
    markdown: string;
    onLinkPress(href: string): void;
    onFileContextMenuAction?(href: string, actionId: string): void;
    renderImage?: MarkdownImageRenderer;
  }) => {
    const embeds = [...props.markdown.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
    const link = props.markdown.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    return createElement(
      "div",
      null,
      createElement(
        "button",
        { onClick: () => props.onLinkPress(link?.[2] ?? "target.ts") },
        link?.[1] ?? props.markdown,
      ),
      link &&
        createElement(
          "button",
          { onClick: () => props.onFileContextMenuAction?.(link[2]!, "save") },
          "Save or share",
        ),
      embeds.map(([, alt, href], index) =>
        createElement(
          Fragment,
          // oxlint-disable-next-line react/no-array-index-key -- the mock's embeds never reorder
          { key: index },
          props.renderImage?.({ href: href!, alt: alt!, title: null }),
        ),
      ),
    );
  },
}));
vi.mock("@legendapp/list/keyboard", () => ({
  KeyboardAwareLegendList: (props: {
    data: ThreadFeedEntry[];
    renderItem(info: { item: ThreadFeedEntry; index: number }): ReactNode;
  }) =>
    props.data.map((item, index) =>
      createElement("div", { key: item.id }, props.renderItem({ item, index })),
    ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: vi.fn() },
}));
vi.mock("react-native-nitro-modules", () => ({
  NitroModules: { hasHybridObject: () => false },
}));
vi.mock("@legendapp/list/react-native", () => ({
  useViewabilityAmount: (callback: (token: { sizeVisible: number }) => void) =>
    useEffect(() => callback({ sizeVisible: 1 }), [callback]),
}));
vi.mock("react-native-reanimated", () => {
  const transition = { delay: () => transition, duration: () => transition };
  return {
    default: { View: ({ children }: { children?: ReactNode }) => children },
    FadeIn: transition,
    FadeInDown: transition,
    FadeInUp: transition,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("expo/fetch", () => ({}));
vi.mock("react-native-svg", () => ({}));
vi.mock("uniwind", () => ({}));
vi.mock("../components/ui/Dialog", () => ({}));
vi.mock("../components/ui/Sheet", () => ({
  Sheet: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/ui/ListActionRow", () => ({
  ListActionRow: ({ label, onPress }: { label: string; onPress(): void }) =>
    createElement("button", { onClick: onPress }, label),
}));
vi.mock("../components/ui/NativePresentation", () => ({
  PresentationSource: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../components/ui/Menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => children,
}));
function previewPath(item: FilePreviewItem) {
  return "resource" in item && "path" in item.resource ? item.resource.path : null;
}

vi.mock("../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: ({ source }: { source: FilePreviewSource | null }) =>
    source
      ? createElement("div", {
          "data-file-preview": source.name,
          "data-selected-path": previewPath(source),
          "data-gallery": JSON.stringify(source.gallery?.map(previewPath)),
        })
      : null,
}));
vi.mock("../components/ui/Toast", () => ({ Toast: () => null }));
vi.mock("../components/ui/VideoPreviewModal", () => ({ VideoPreviewModal: () => null }));
vi.mock("../components/ComposerContextSheet", () => ({}));
vi.mock("../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => vi.fn() }));
vi.mock("../native/useMarkdownImageSource", () => ({ useMarkdownImageSource: () => vi.fn() }));
vi.mock("../native/useEnrichedLinkVariants", () => ({
  enrichedThreadLinkCustomization: () => undefined,
  enrichedContextLinkCustomization: () => undefined,
  withChipIcon: (value: unknown) => value,
}));
vi.mock("../native/NativeScrollViewMarker", () => ({
  NativeScrollViewMarker: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../features/layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => null,
}));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { baseFontSize: 14 },
    themeAppearance: "dark",
    fontFamilies: { regular: "System", medium: "System", bold: "System" },
    monoFontFamily: "ui-monospace",
  }),
}));
vi.mock("./useUniwindTheme", () => ({
  useUniwindTheme: () => new Proxy({}, { get: () => "#000000" }),
}));
vi.mock("./composerContextClipboard", () => ({}));
vi.mock("./copyTextWithHaptic", () => ({}));
vi.mock("./openExternalUrl", () => ({}));
vi.mock("./attachmentDownload", () => ({
  downloadAndShareAttachment: (...args: unknown[]) => audio.downloadFile(...args),
}));
vi.mock("./uuid", () => ({}));
vi.mock("../features/threads/thread-context-divider", () => ({}));
vi.mock("../features/threads/thread-handoff-row", () => ({ ThreadModelSwitchNote: () => null }));
vi.mock("../features/threads/ThreadGuestShareBar", () => ({ useThreadGuestShare: () => null }));
vi.mock("../features/threads/SecretRequestCard", () => ({}));
vi.mock("../features/threads/LinkRequestCard", () => ({ LinkRequestCard: () => null }));
vi.mock("../features/threads/worktree-setup-card", () => ({}));
vi.mock("../features/threads/CopyTextButton", () => ({ CopyTextButton: () => null }));
vi.mock("../features/threads/thread-work-log", () => ({ THREAD_DISCLOSURE_TRANSITION_MS: 100 }));
vi.mock("../features/threads/thread-subagent-group", () => ({ ThreadSubagentGroup: () => null }));
vi.mock("../features/threads/CollapsibleUserMessageBody", () => ({
  CollapsibleUserMessageBody: (props: { children: ReactNode }) => props.children,
}));
vi.mock("../features/threads/HtmlRenderWebView", () => ({}));
vi.mock("../features/threads/McpAppWebView", () => ({}));
vi.mock("../features/layout/AdaptiveWorkspaceLayout", () => ({
  useWorkspacePaneState: () => ({ fileInspector: { supported: false } }),
}));
vi.mock("../features/threads/thread-workflow-opening", () => ({ useWorkflowOpening: () => null }));
vi.mock("../features/threads/useFileChipShare", () => ({
  useFileChipShare: () => audio.shareFile,
}));
vi.mock("../features/threads/ZoomableImagePressable", async () => {
  const { Pressable } = await import("react-native");
  return { ZoomableImagePressable: Pressable };
});
vi.mock("../features/review/ReviewCommentCard", () => ({ useReviewCommentColors: () => ({}) }));
vi.mock("../features/prompt-links/prompt-link-actions", () => ({}));
vi.mock("@react-navigation/elements", async () => {
  const { createContext } = await import("react");
  return { HeaderHeightContext: createContext(0) };
});

describe("ThreadInlineFilePreview playback", () => {
  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(() => {
    audio.focused = true;
    audio.sessionOwned = false;
    audio.setSessionOwner.mockImplementation((owned) => {
      audio.sessionOwned = owned;
    });
    audio.player.pause.mockReset();
    audio.enabled = true;
    audio.setActive.mockImplementation(async (enabled) => {
      audio.enabled = enabled;
    });
    // Expo's play() silently does nothing while its global gate is disabled.
    audio.player.play.mockImplementation(() => {
      if (audio.enabled) audio.played();
    });
    audio.video.addListener.mockImplementation(
      (event: string, listener: (event: { isPlaying: boolean }) => void) => {
        if (event === "playbackRequestedChange") {
          const requestListener = listener as unknown as (event: {
            isPlaybackRequested: boolean;
          }) => void;
          audio.videoRequestListeners.add(requestListener);
          return { remove: () => audio.videoRequestListeners.delete(requestListener) };
        }
        if (event === "statusChange") {
          const statusListener = listener as unknown as (event: { status: string }) => void;
          audio.videoStatusListeners.add(statusListener);
          return { remove: () => audio.videoStatusListeners.delete(statusListener) };
        }
        if (event === "playToEnd") {
          const endListener = listener as unknown as () => void;
          audio.videoEndListeners.add(endListener);
          return { remove: () => audio.videoEndListeners.delete(endListener) };
        }
        audio.videoListeners.add(listener);
        return { remove: () => audio.videoListeners.delete(listener) };
      },
    );
    audio.video.play.mockImplementation(() => {
      audio.video.playing = true;
      audio.video.playbackRequested = true;
      for (const listener of audio.videoRequestListeners) listener({ isPlaybackRequested: true });
      for (const listener of audio.videoListeners) listener({ isPlaying: audio.video.playing });
    });
    audio.video.pause.mockImplementation(() => {
      const wasRequested = audio.video.playbackRequested;
      const wasPlaying = audio.video.playing;
      audio.video.playbackRequested = false;
      audio.video.playing = false;
      if (wasRequested) {
        for (const listener of audio.videoRequestListeners)
          listener({ isPlaybackRequested: false });
      }
      if (wasPlaying) {
        for (const listener of audio.videoListeners) listener({ isPlaying: false });
      }
    });
  });
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    vi.clearAllMocks();
    audio.createUrl.mockReset();
    audio.downloadFile.mockReset();
    audio.shareFile.mockReset();
    audio.query.mockReset();
    audio.refresh.mockReset();
    audio.setAudioMode.mockReset();
    audio.setActive.mockReset();
    audio.video.status = "readyToPlay";
    audio.status = {
      playing: false,
      isLoaded: false,
      error: null,
      didJustFinish: false,
      currentTime: 0,
      duration: 10,
      isBuffering: false,
    };
  });

  it.each(["file", "blur"] as const)(
    "cancels a pending download on viewer %s changes",
    async (change) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const { useFileChipShare } = await vi.importActual<
        typeof import("../features/threads/useFileChipShare")
      >("../features/threads/useFileChipShare");
      const pending = Promise.withResolvers<{ _tag: "Success"; value: { relativeUrl: string } }>();
      const result = { _tag: "Success" as const, value: { relativeUrl: "/api/assets/file" } };
      const next = Promise.withResolvers<typeof result>();
      audio.createUrl.mockReturnValueOnce(pending.promise).mockReturnValueOnce(next.promise);
      audio.downloadFile.mockResolvedValue(undefined);
      function Save({ path }: { path: string }) {
        const share = useFileChipShare(
          EnvironmentId.make("environment-1"),
          ThreadId.make("thread-1"),
          "save",
          { filePath: path },
        );
        return createElement(
          "button",
          { onClick: () => void share({ fullPath: "/repo/" + path }) },
          "save",
        );
      }
      const container = document.createElement("div");
      root = createRoot(container);
      await act(async () => root?.render(createElement(Save, { path: "old.bin" })));
      await act(async () => container.querySelector("button")!.click());
      expect(audio.createUrl).toHaveBeenCalledTimes(1);
      const nextPath = change === "file" ? "new.bin" : "old.bin";
      if (change === "blur") {
        audio.focused = false;
        await act(async () => root?.render(createElement(Save, { path: "old.bin" })));
        audio.focused = true;
      }
      await act(async () => root?.render(createElement(Save, { path: nextPath })));
      await act(async () => container.querySelector("button")!.click());
      expect(audio.createUrl).toHaveBeenCalledTimes(2);
      await act(async () => pending.resolve(result));
      expect(audio.downloadFile).not.toHaveBeenCalled();
      await act(async () => container.querySelector("button")!.click());
      expect(audio.createUrl).toHaveBeenCalledTimes(2);
      await act(async () => next.resolve(result));
      expect(audio.downloadFile).toHaveBeenCalledTimes(1);
      expect(audio.downloadFile).toHaveBeenCalledWith(
        expect.objectContaining({ attachment: expect.objectContaining({ name: nextPath }) }),
      );
    },
  );

  it.each(["file", "blur"] as const)(
    "keeps a workspace save pending across repeat taps and allows retry after %s",
    async (change) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const pending = Promise.withResolvers<void>();
      const next = Promise.withResolvers<void>();
      audio.shareFile
        .mockReturnValueOnce(pending.promise)
        .mockReturnValueOnce(next.promise)
        .mockResolvedValue(undefined);
      function Save({ path }: { path: string }) {
        const { save, saving } = useWorkspaceFileSave({
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
          cwd: "/repo",
          relativePath: path,
        });
        return createElement(
          "button",
          {
            onClick: () => {
              save();
              save();
            },
          },
          saving ? "preparing" : "save",
        );
      }
      const container = document.createElement("div");
      root = createRoot(container);
      await act(async () => root?.render(createElement(Save, { path: "old.bin" })));
      const button = container.querySelector("button")!;
      await act(async () => button.click());
      expect(audio.shareFile).toHaveBeenCalledTimes(1);
      expect(button.textContent).toBe("preparing");
      if (change === "blur") {
        audio.focused = false;
        await act(async () => root?.render(createElement(Save, { path: "old.bin" })));
        audio.focused = true;
      }
      await act(async () =>
        root?.render(createElement(Save, { path: change === "file" ? "new.bin" : "old.bin" })),
      );
      expect(button.textContent).toBe("save");
      await act(async () => button.click());
      expect(audio.shareFile).toHaveBeenCalledTimes(2);
      await act(async () => pending.resolve());
      expect(button.textContent).toBe("preparing");
      await act(async () => next.resolve());
      expect(button.textContent).toBe("save");
      await act(async () => button.click());
      expect(audio.shareFile).toHaveBeenCalledTimes(3);
      expect(button.textContent).toBe("save");
    },
  );

  it.each([
    { name: "report.pdf", expectedPath: "/repo/report.pdf", media: true },
    { name: "target.ts", expectedPath: "/repo/archive/target.ts", media: false },
  ])("saves the same $name that Open selects", async ({ name, expectedPath, media }) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("message-1");
    const timestamp = "2026-10-20T00:00:00.000Z";
    audio.query.mockImplementation(async (_registry, query: { input: { path?: string } }) => ({
      _tag: "Success",
      value: query.input.path
        ? { kind: "file" }
        : { entries: [{ path: `archive/${name}`, kind: "file" }] },
    }));
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () =>
      root!.render(
        createElement(ThreadFeed, {
          environmentId,
          threadId,
          detailRef: null,
          threadTitle: "preview",
          workspaceRoot: "/repo",
          feed: [
            {
              type: "message",
              id: messageId,
              createdAt: timestamp,
              message: {
                id: messageId,
                role: "assistant",
                text: `[Open file](${name})`,
                attachments: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                runId: null,
                streaming: false,
                visibility: "local",
                sourceThreadId: threadId,
              },
            },
          ],
          queuedMessages: [],
          dispatchingMessageId: null,
          onEditPendingMessage: null,
          contentPresentation: { kind: "ready" },
          latestRun: null,
          activeWorkStartedAt: null,
          listRef: { current: null },
          freeze: { value: false } as Parameters<typeof ThreadFeed>[0]["freeze"],
          contentInsetEndAdjustment: { value: 0 } as Parameters<
            typeof ThreadFeed
          >[0]["contentInsetEndAdjustment"],
          anchorMessageId: null,
          keyboardOffset: 0,
        }),
      ),
    );
    const [open, save] = container.querySelectorAll("button");
    await act(async () => open!.click());
    if (media) {
      expect(
        container.querySelector("[data-file-preview]")?.getAttribute("data-selected-path"),
      ).toBe(expectedPath);
    } else {
      expect(audio.navigate).toHaveBeenCalledExactlyOnceWith("ThreadFile", {
        environmentId,
        threadId,
        path: ["archive", name],
      });
    }
    await act(async () => save!.click());
    expect(audio.shareFile).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ fullPath: expectedPath }),
      "share",
    );
  });

  it("plays inline, opens the file viewer, and yields viewer playback to recording", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    audio.status = { ...audio.status, isLoaded: true };
    const container = document.createElement("div");
    root = createRoot(container);
    const openViewer = () =>
      root!.render(
        createElement(AudioFilePreview, {
          uri: "https://example.com/sound.mp3",
          environmentId: null,
          onRetry() {},
        }),
      );
    await act(async () =>
      root!.render(
        createElement(ThreadInlineFilePreview, {
          source: { kind: "document", name: "sound.mp3", uri: "https://example.com/sound.mp3" },
          onOpen: openViewer,
        }),
      ),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Play audio"]')!.click(),
    );
    expect(audio.played).toHaveBeenCalledOnce();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Open sound.mp3"]')!.click(),
    );
    expect(audio.enabled).toBe(true);
    const play = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Play",
    )!;
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(2);
    audio.player.pause.mockClear();
    let recording!: ReturnType<typeof acquireAudioSession>;
    await act(async () => {
      recording = acquireAudioSession("recording");
    });
    expect(audio.player.pause).toHaveBeenCalledOnce();
    await activateAudioSession(recording);
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(2);
    await releaseAudioSession(recording);
    await act(async () => play.click());
    expect(audio.played).toHaveBeenCalledTimes(3);
    expect(audio.enabled).toBe(true);
  });

  it("keeps thread video playback and native controls working after audio releases", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const recording = acquireAudioSession("recording");
    await activateAudioSession(recording);
    await releaseAudioSession(recording);
    const modes = audio.setAudioMode.mock.calls.length;
    const activations = audio.setActive.mock.calls.length;
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () =>
      root!.render(
        createElement(MediaVideoPlayer, {
          uri: "https://example.com/clip.mp4",
          name: "clip.mp4",
          thumbnailKey: "clip",
          expanded: true,
          autoPlay: true,
        }),
      ),
    );
    expect(audio.video.playing).toBe(true);
    expect(audio.setAudioMode).toHaveBeenCalledTimes(modes);
    expect(audio.setActive).toHaveBeenCalledTimes(activations);
    audio.video.pause();
    audio.video.play();
    expect(audio.video.playing).toBe(true);
    const takeover = acquireAudioSession("recording");
    expect(audio.video.playing).toBe(false);
    await activateAudioSession(takeover);
    audio.video.play();
    expect(audio.video.playing).toBe(false);
    await releaseAudioSession(takeover);
    audio.video.play();
    expect(audio.video.playing).toBe(true);
    await act(async () => root!.unmount());
    root = undefined;
    expect(audio.video.playing).toBe(false);
  });

  it("keeps a started inline audio player mounted when its row scrolls out of view", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    audio.status = { ...audio.status, isLoaded: true };
    const container = document.createElement("div");
    root = createRoot(container);
    const retainRow = vi.fn();
    const render = (visible: boolean) =>
      root!.render(
        createElement(
          ThreadMediaRetainContext,
          { value: retainRow },
          createElement(
            ThreadMediaVisibleContext,
            { value: visible },
            createElement(ThreadInlineFilePreview, {
              source: { kind: "document", name: "sound.mp3", uri: "https://example.com/sound.mp3" },
              onOpen() {},
            }),
          ),
        ),
      );
    await act(async () => render(true));
    const playButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Play audio"]');
    const pauseButton = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Pause audio"]');
    expect(playButton()).not.toBeNull();
    // An idle preview still unmounts off-screen, so off-screen rows stay cheap.
    await act(async () => render(false));
    expect(playButton()).toBeNull();
    await act(async () => render(true));
    await act(async () => playButton()!.click());
    expect(audio.player.play).toHaveBeenCalledOnce();
    expect(pauseButton()).not.toBeNull();
    // The feed list recycles rows beyond its draw distance, so the row itself is pinned too.
    expect(retainRow).toHaveBeenLastCalledWith(true);
    audio.player.release.mockClear();
    audio.player.pause.mockClear();
    // Scrolling the playing chip out of view (or a new reply pushing it out)
    // must not unmount it: unmounting disposes the native player mid-playback.
    await act(async () => render(false));
    expect(pauseButton()).not.toBeNull();
    expect(audio.player.release).not.toHaveBeenCalled();
    expect(audio.player.pause).not.toHaveBeenCalled();
    // Once playback finishes, the off-screen preview can unmount again.
    audio.status = { ...audio.status, didJustFinish: true, currentTime: 10 };
    await act(async () => render(false));
    expect(pauseButton()).toBeNull();
    expect(playButton()).toBeNull();
    expect(audio.player.release).toHaveBeenCalledOnce();
    expect(retainRow).toHaveBeenLastCalledWith(false);
  });
});

describe("PDF preview detection", () => {
  it.each([
    [{ name: "download", mimeType: "APPLICATION/PDF; charset=binary" }, true],
    [{ name: "https://example.com/report.pdf?signature=abc#page=2" }, true],
  ])("classifies %j as %s", (file, expected) => {
    expect(isPdfFile(file)).toBe(expected);
  });
});

describe("inline file previews", () => {
  it.each([
    [{ name: "sound.MP3" }, "audio"],
    [{ name: "sound", mimeType: "audio/wav" }, "audio"],
    [{ name: "file.zip" }, null],
  ])("classifies %j as %s", (file, expected) => {
    expect(inlineFilePreviewKind(file)).toBe(expected);
  });
});

describe("ThreadFeed previews", () => {
  it("opens a tapped workspace image on its own gallery page, in message order", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("message-1");
    const timestamp = "2026-10-20T00:00:00.000Z";
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(ThreadFeed, {
            environmentId: EnvironmentId.make("environment-1"),
            threadId,
            detailRef: null,
            threadTitle: "preview",
            workspaceRoot: "/repo",
            feed: [
              {
                type: "message",
                id: messageId,
                createdAt: timestamp,
                message: {
                  id: messageId,
                  role: "assistant",
                  text: "![Red](./red.png)\n\n![Blue](./blue.png)",
                  attachments: [],
                  createdAt: timestamp,
                  updatedAt: timestamp,
                  runId: null,
                  streaming: false,
                  visibility: "local",
                  sourceThreadId: threadId,
                },
              },
            ],
            queuedMessages: [],
            dispatchingMessageId: null,
            onEditPendingMessage: null,
            contentPresentation: { kind: "ready" },
            latestRun: null,
            activeWorkStartedAt: null,
            listRef: { current: null },
            freeze: { value: false } as Parameters<typeof ThreadFeed>[0]["freeze"],
            contentInsetEndAdjustment: { value: 0 } as Parameters<
              typeof ThreadFeed
            >[0]["contentInsetEndAdjustment"],
            anchorMessageId: null,
            keyboardOffset: 0,
          }),
        ),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>(`[aria-label="Red"]`)!.click(),
      );
      const preview = container.querySelector("[data-file-preview]");
      expect(preview?.getAttribute("data-selected-path")).toBe("/repo/./red.png");
      expect(preview?.getAttribute("data-gallery")).toBe(
        JSON.stringify(["/repo/./red.png", "/repo/./blue.png"]),
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
});
