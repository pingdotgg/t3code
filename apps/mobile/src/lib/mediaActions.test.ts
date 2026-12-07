import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  sessions: new Map<string, Pick<AuthSessionState, "authenticated" | "scopes">>(),
  refresh: vi.fn(),
  download: vi.fn(),
  downloadPreview: vi.fn(),
  saveImage: vi.fn(),
  shareLocal: vi.fn(),
  shareDraft: vi.fn(),
  navigate: vi.fn(),
  copy: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("react", () => ({
  useEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useState: <A>(initial: A) => [initial, () => {}],
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: {
    get OS() {
      return "android";
    },
  },
  ToastAndroid: { show: state.toast, SHORT: 0 },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
vi.mock("./markdownLinks", () => ({
  normalizeNativeMarkdownUrl: (uri: string) => uri,
}));
vi.mock("../state/assets", () => ({
  refreshAssetUrlState: (environmentId: string, resource: unknown) =>
    state.refresh(environmentId, resource),
}));
vi.mock("expo-file-system", () => ({
  File: class {
    readonly size = 128;
  },
}));
vi.mock("../state/session", () => ({
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (environmentId: string) => ({
    data: state.sessions.get(environmentId) ?? null,
    error: null,
  }),
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (environmentId: string) => {
      const session = state.sessions.get(environmentId);
      return session === undefined ? AsyncResult.initial() : AsyncResult.success(session);
    },
  },
}));
vi.mock("./attachmentDownload", () => ({
  downloadAndShareAttachment: state.download,
  downloadAttachmentForPreview: state.downloadPreview,
  shareLocalAttachment: state.shareLocal,
}));
vi.mock("./saveToMediaLibrary", () => ({
  mediaLibraryKind: (mimeType: string) =>
    mimeType === "image/png" ? "image" : mimeType === "video/mp4" ? "video" : null,
  saveToMediaLibrary: state.saveImage,
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: async () => {},
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("./copyTextWithHaptic", () => ({ copyTextWithHaptic: state.copy }));
vi.mock("./localAttachmentPreview", () => ({
  loadLocalAttachmentPreview: async () => ({ share: state.shareDraft, dispose: vi.fn() }),
}));

import { useFileChipShare } from "../features/threads/useFileChipShare";
import { useMediaActions } from "../state/mediaActions";
import { refreshMediaPreviewUri } from "../state/hostMediaDownload";
import type { MediaActionsSource } from "./mediaActionsSource";

const environmentId = EnvironmentId.make("media-environment");
const otherEnvironmentId = EnvironmentId.make("other-environment");
const threadId = ThreadId.make("media-thread");
const granted: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [AuthFilesystemReadScope],
};
const denied: Pick<AuthSessionState, "authenticated" | "scopes"> = {
  authenticated: true,
  scopes: [],
};

function hostSource(_tag: "workspace-file" | "media-file" = "media-file"): MediaActionsSource {
  return {
    environmentId,
    threadId,
    resource: { _tag, threadId, path: "/repo/image.png" },
    reference: { kind: "file", path: "/repo/image.png", relativePath: "image.png" },
    name: "image.png",
    mimeType: "image/png",
  };
}

beforeEach(() => {
  state.sessions.clear();
  state.sessions.set(environmentId, denied);
  state.refresh.mockReset().mockResolvedValue({ url: "https://host.test/image.png" });
  state.download.mockReset().mockResolvedValue(undefined);
  state.downloadPreview.mockReset();
  state.saveImage.mockReset().mockResolvedValue(undefined);
  state.shareLocal.mockReset().mockResolvedValue(undefined);
  state.shareDraft.mockReset().mockResolvedValue(undefined);
  state.navigate.mockReset();
  state.copy.mockReset();
});

it.each(["media-file"] as const)(
  "blocks denied %s sharing and file opening while preserving path copying",
  async (_tag) => {
    const media = useMediaActions(hostSource(_tag));
    await media.share();
    media.actions.find(({ id }) => id === "open-file")!.run();
    media.actions.find(({ id }) => id === "copy-full-path")!.run();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(state.download).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.copy).toHaveBeenCalledWith("/repo/image.png");
    expect(media.actions.find(({ id }) => id === "save")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "save-to-library")?.disabled).toBe(true);
    expect(media.actions.find(({ id }) => id === "open-file")?.disabled).toBe(true);
  },
);

it.each([false, true])("uses the media environment's grant (allowed: %s)", async (allowed) => {
  state.sessions.set(environmentId, allowed ? granted : denied);
  state.sessions.set(otherEnvironmentId, allowed ? denied : granted);

  await useMediaActions(hostSource()).share();

  expect(state.refresh).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(state.download).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it.each(["https://cdn.test/image.png", "file:///device/image.png"])(
  "shares direct media without a host grant: %s",
  async (uri) => {
    await useMediaActions({ uri, name: "image.png", mimeType: "image/png" }).share();

    expect(state.refresh).not.toHaveBeenCalled();
    expect(uri.startsWith("file:") ? state.shareLocal : state.download).toHaveBeenCalledOnce();
  },
);

it("saves a host image from its downloaded file, then removes the file", async () => {
  state.sessions.set(environmentId, granted);
  const disposed = Promise.withResolvers<void>();
  state.downloadPreview.mockResolvedValue({
    uri: "file:///cache/image.png",
    dispose: disposed.resolve,
  });

  useMediaActions(hostSource())
    .actions.find(({ id }) => id === "save-to-library")!
    .run();
  await disposed.promise;

  expect(state.downloadPreview).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://host.test/image.png" }),
  );
  expect(state.saveImage).toHaveBeenCalledWith("file:///cache/image.png", "image/png", "image.png");
});

it.each(["ios", "android"] as const)(
  "the %s file chip and thumbnail reuse a verified clip only after a new grant",
  async (platform) => {
    const os = vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const path = `/repo/${platform}.mp4`;
    const name = `${platform}.mp4`;
    const mimeType = "video/mp4";
    const resource = { _tag: "media-file", path, threadId } as const;
    state.sessions.set(environmentId, granted);
    const saved = Promise.withResolvers<void>();
    state.saveImage.mockImplementationOnce(saved.resolve);
    state.refresh.mockImplementation(async () => ({
      url: `https://host.test/grant-${state.refresh.mock.calls.length}/clip.mp4`,
      fileRevision: "same-host-revision",
    }));
    state.downloadPreview.mockResolvedValue({ uri: "file:///cache/clip.mp4", dispose: vi.fn() });
    useFileChipShare(environmentId, threadId, "chip")({ fullPath: path }, "save-to-library");
    await saved.promise;

    const second = useMediaActions({ environmentId, resource, name, mimeType });
    await second.actions.find(({ id }) => id === "save-to-library")!.run();
    expect(state.refresh).toHaveBeenCalledTimes(3);
    expect(state.downloadPreview).toHaveBeenCalledOnce();
    expect(state.saveImage).toHaveBeenCalledTimes(2);

    const viewer = new AbortController();
    const metadata = { name, mimeType };
    expect(await refreshMediaPreviewUri(environmentId, resource, metadata, viewer.signal)).toBe(
      "file:///cache/clip.mp4",
    );
    viewer.abort();
    state.refresh.mockResolvedValueOnce({
      url: "https://host.test/regenerated.mp4",
      fileRevision: "replaced",
    });
    expect(
      await refreshMediaPreviewUri(environmentId, resource, metadata, new AbortController().signal),
    ).toBe("https://host.test/regenerated.mp4");
    expect(state.downloadPreview).toHaveBeenCalledOnce();
    state.refresh.mockResolvedValueOnce(null);
    expect(
      await refreshMediaPreviewUri(environmentId, resource, metadata, new AbortController().signal),
    ).toBeNull();

    state.sessions.set(environmentId, denied);
    await second.actions.find(({ id }) => id === "save-to-library")!.run();
    expect(state.saveImage).toHaveBeenCalledTimes(2);
    os.mockRestore();
  },
);
