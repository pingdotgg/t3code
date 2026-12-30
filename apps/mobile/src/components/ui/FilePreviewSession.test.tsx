import { act, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { downloadAttachmentForPreview } from "../../lib/attachmentDownload";
import type { downloadAndShareAttachment } from "../../lib/attachmentDownload";
import type { useMediaActions } from "../../state/mediaActions";

const harness = vi.hoisted(() => ({
  refreshAssetUrl:
    vi.fn<(environmentId: string, resource: { url: string }) => Promise<string | null>>(),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  previews: [] as unknown[],
  imageFails: false,
  fetch: vi.fn<(uri: string) => Promise<{ ok: boolean }>>(),
  openExternalUrl: vi.fn<(url: string) => Promise<boolean>>(),
  ResponseMismatch: class ResponseMismatch extends Error {},
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  refreshAssetUrl: harness.refreshAssetUrl,
  useRefreshAssetUrl: (environmentId: string, resource: { url: string }) => () =>
    harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
  FileResponseMismatchError: harness.ResponseMismatch,
  isFileResponseMismatch: (error: unknown) => error instanceof harness.ResponseMismatch,
}));
vi.mock("expo/fetch", () => ({ fetch: harness.fetch }));
vi.mock("../../lib/previewPresentation", () => ({ usePreviewPresentation: () => {} }));
vi.mock("./Dialog", () => ({ alert: harness.alert }));
vi.mock("./Button", () => ({ Button: () => null }));
vi.mock("./SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("./AppText", () => ({ AppText: () => null }));
vi.mock("../PdfPreview", () => import("../PdfPreview.android"));
vi.mock("../../features/files/FilePasswordPrompt", () => ({ FilePasswordPrompt: () => null }));
vi.mock("../../features/files/FilePreviewFeedback", () => ({
  FilePreviewLoading: ({ message }: { message: string }) => <p>{message}</p>,
  FilePreviewNotice: ({ title }: { title: string }) => <p>{title}</p>,
}));
vi.mock("./ControlPill", () => ({
  ControlPill: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: harness.openExternalUrl,
  tryOpenWebLink: vi.fn(),
}));
vi.mock("react-native-pdf-jsi", () => ({
  default: () => <p>Project manual</p>,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    open() {
      return { readBytes: () => new TextEncoder().encode("%PDF-"), close: () => {} };
    }
  },
  FileMode: { ReadOnly: "r" },
}));
vi.mock("../MediaPreviewHeader", () => ({
  MediaPreviewHeader: ({ media }: { media: ReturnType<typeof useMediaActions> }) =>
    media.actions
      .filter(({ id }) => id === "save" || id === "save-to-library")
      .map(({ id, disabled, run, title }) => (
        <button
          key={id}
          data-action={id === "save" ? "share" : id}
          disabled={disabled}
          onClick={run}
        >
          {title}
        </button>
      )),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: (environmentId: string) => environmentId },
}));
const grant = { authenticated: true, scopes: [AuthFilesystemReadScope] };
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: grant, error: null }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => AsyncResult.success(grant) },
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({ notificationAsync: vi.fn() }));
vi.mock("react-native", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Platform: { OS: "android", Version: 35 },
  Pressable: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
    FailedComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    const Failed = harness.imageFails ? props.FailedComponent : undefined;
    if (!Header) return Failed ? <Failed imageIndex={index} /> : null;
    return (
      <>
        {Failed ? <Failed imageIndex={index} /> : null}
        <Header imageIndex={index} />
        {props.images.map(({ uri }, imageIndex) => (
          <button key={uri} data-page={imageIndex} onClick={() => setIndex(imageIndex)} />
        ))}
      </>
    );
  },
}));

import { FilePreviewModal as AndroidFilePreviewModal } from "./FilePreviewModal.android";
import type { FilePreviewItem, FilePreviewViewerProps } from "./FilePreviewModal.types";
import { FilePreviewSession } from "./FilePreviewSession";
import { pullRequestImageSource } from "../../features/pull-requests/pullRequestMediaSource";

function Viewer(props: FilePreviewViewerProps) {
  useState(() => harness.mounts++);
  harness.previews.push(props.source);
  const { onPresent } = props;
  // Stands in for the native presentation starting.
  useEffect(() => onPresent?.(() => harness.presentationFinished), [onPresent]);
  return null;
}

const environmentId = EnvironmentId.make("environment");
const image = (url: string): FilePreviewItem => ({
  kind: "image",
  environmentId,
  resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url },
});

async function openGallery(
  selected: FilePreviewItem,
  gallery: readonly FilePreviewItem[],
  progressiveGallery: boolean,
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.previews.length = 0;
  harness.mounts = 0;
  harness.alert.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRequestClose = vi.fn();
  const source = { ...selected, gallery };
  await act(async () =>
    root.render(
      progressiveGallery ? (
        <FilePreviewSession
          source={source}
          onRequestClose={onRequestClose}
          progressiveGallery
          Viewer={Viewer}
        />
      ) : (
        <AndroidFilePreviewModal source={source} onRequestClose={onRequestClose} />
      ),
    ),
  );
  return {
    container,
    onRequestClose,
    [Symbol.asyncDispose]: () => act(async () => root.unmount()),
  };
}

it.each([true, false])(
  "keeps the gallery stable while a sibling is still resolving (progressive: %s)",
  async (progressiveGallery) => {
    const slow = Promise.withResolvers<string>();
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) =>
      resource.url.endsWith("slow.png") ? slow.promise : "https://signed.test/a.png",
    );
    const selected = image("https://github.com/a.png");
    await using _preview = await openGallery(
      selected,
      [image("https://github.com/slow.png"), selected],
      progressiveGallery,
    );

    if (progressiveGallery) {
      expect(harness.previews.at(-1)).toMatchObject({
        kind: "image",
        selectedIndex: 1,
        images: [
          expect.not.objectContaining({ uri: expect.anything() }),
          { uri: "https://signed.test/a.png" },
        ],
      });
    } else {
      expect(harness.previews).toEqual([]);
    }
    await act(async () => slow.resolve("https://signed.test/slow.png"));
    expect(harness.previews.at(-1)).toMatchObject({
      selectedIndex: 1,
      images: [{ uri: "https://signed.test/slow.png" }, { uri: "https://signed.test/a.png" }],
    });
    expect(harness.mounts).toBe(1);
  },
);

it.each([
  // The progressive viewer already gave the missing image a page; a viewer that waits opens without it.
  [
    true,
    1,
    [{ failed: true }, { uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }],
  ],
  [false, 0, [{ uri: "https://signed.test/a.png" }, { uri: "https://signed.test/c.png" }]],
])(
  "opens the gallery when a sibling cannot be resolved (progressive: %s)",
  async (progressiveGallery, selectedIndex, images) => {
    harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
      if (resource.url.endsWith("missing.png")) throw new Error("not found");
      return `https://signed.test/${resource.url.split("/").pop()}`;
    });
    const selected = image("https://github.com/a.png");
    await using preview = await openGallery(
      selected,
      [image("https://github.com/missing.png"), selected, image("https://github.com/c.png")],
      progressiveGallery,
    );

    expect(preview.onRequestClose).not.toHaveBeenCalled();
    expect(harness.alert).not.toHaveBeenCalled();
    expect(harness.previews.at(-1)).toEqual({
      kind: "image",
      selectedIndex,
      images: images.map((page) => expect.objectContaining(page)),
    });
  },
);

it("gives each page the web address its image was written with, not the signed one", async () => {
  harness.refreshAssetUrl.mockResolvedValue("https://signed.test/logo.png");
  const page = "https://github.com/acme/app/blob/main/logo.png";
  const pullRequestImage = pullRequestImageSource(page, { environmentId, cwd: "/repo" });
  const chatImage: FilePreviewItem = {
    kind: "image",
    uri: "https://example.com/shot.png",
    actionsSource: {
      reference: { kind: "url", url: "//example.com/shot.png" },
      uri: "https://example.com/shot.png",
      name: "shot.png",
      mimeType: "image/png",
    },
  };
  const workspaceImage: FilePreviewItem = { kind: "image", uri: "file:///work/local.png" };
  await using _preview = await openGallery(
    pullRequestImage,
    [pullRequestImage, chatImage, workspaceImage],
    true,
  );

  expect(harness.previews.at(-1)).toMatchObject({
    images: [
      { uri: "https://signed.test/logo.png", originalUrl: page },
      { originalUrl: "https://example.com/shot.png" },
      expect.not.objectContaining({ originalUrl: expect.anything() }),
    ],
  });
});

it.each([
  ["a lone linked image that fails to load and whose server answers", true, 1, true, true],
  ["a lone linked image that loads", false, 1, true, false],
  ["a lone linked image that fails while the server is unreachable", true, 1, false, false],
  ["a failed image in a gallery", true, 2, true, false],
])("hands %s to the browser: %s", async (_case, fails, pages, answers, handedOff) => {
  const page = "https://example.org/full.png";
  const linked: FilePreviewItem = {
    kind: "image",
    uri: page,
    webLink: true,
    actionsSource: {
      reference: { kind: "url", url: page },
      uri: page,
      name: "full.png",
      mimeType: "image/png",
    },
  };
  const sibling: FilePreviewItem = { kind: "image", uri: "https://example.org/other.png" };
  harness.imageFails = fails;
  harness.openExternalUrl.mockReset().mockResolvedValue(true);
  harness.fetch.mockReset();
  if (answers) harness.fetch.mockResolvedValue({ ok: false });
  else harness.fetch.mockRejectedValue(new Error("offline"));
  try {
    await using preview = await openGallery(
      linked,
      pages === 1 ? [linked] : [linked, sibling],
      false,
    );
    await act(async () => {});

    expect(harness.openExternalUrl.mock.calls).toEqual(handedOff ? [[page, "markdown-link"]] : []);
    expect(preview.onRequestClose).toHaveBeenCalledTimes(handedOff ? 1 : 0);
    expect(harness.alert).not.toHaveBeenCalled();
  } finally {
    harness.imageFails = false;
  }
});

it("closes the preview when the selected image cannot be resolved", async () => {
  harness.refreshAssetUrl.mockImplementation(async (_environmentId, resource) => {
    if (resource.url.endsWith("missing.png")) throw new Error("not found");
    return `https://signed.test/${resource.url.split("/").pop()}`;
  });
  const selected = image("https://github.com/missing.png");
  await using preview = await openGallery(
    selected,
    [image("https://github.com/a.png"), selected],
    true,
  );

  expect(preview.onRequestClose).toHaveBeenCalledOnce();
  expect(harness.alert).toHaveBeenCalledOnce();
});

it("loads a workspace PDF when retried after reconnecting through a new address", async () => {
  const unavailableUrl = "https://previous.test/manual.pdf";
  const currentUrl = "https://reconnected.test/manual.pdf";
  const localPdf = "file:///cache/manual.pdf";
  const resource = {
    _tag: "workspace-file",
    threadId: ThreadId.make("thread"),
    path: "/repo/manual.pdf",
  } as const;
  const pdf = {
    kind: "pdf",
    name: "manual.pdf",
    uri: unavailableUrl,
    actionsSource: { name: "manual.pdf", mimeType: "application/pdf", environmentId, resource },
  } as const;
  let reachableUrl: string | null = null;
  harness.refreshAssetUrl.mockImplementation(async () => reachableUrl);
  harness.download.mockImplementation(async ({ url }) => {
    if (url !== reachableUrl) throw new Error("Address unreachable");
    return { uri: localPdf, share: async () => {}, dispose: () => {} };
  });
  await using preview = await openGallery(pdf, [], false);
  expect(preview.container.textContent).toContain("Could not load PDF");

  reachableUrl = currentUrl;
  const retry = [...preview.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  )!;
  await act(async () => retry.click());
  expect(preview.container.textContent).toBe("Project manual");
});
