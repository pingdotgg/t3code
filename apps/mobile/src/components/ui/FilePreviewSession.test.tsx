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
  fileRevision: undefined as string | undefined,
  cachePath: vi.fn<(key: string) => Promise<string | null>>(async () => null),
  alert: vi.fn(),
  share: vi.fn<typeof downloadAndShareAttachment>(),
  download: vi.fn<typeof downloadAttachmentForPreview>(),
  previews: [] as unknown[],
  mounts: 0,
  presentationFinished: false,
}));

vi.mock("../../state/assets", () => ({
  refreshAssetUrlSuccess: async (environmentId: string, resource: { url: string }) => {
    const url = await harness.refreshAssetUrl(environmentId, resource);
    return url === null ? null : { _tag: "Success", url, fileRevision: harness.fileRevision };
  },
  useRefreshAssetUrl: (environmentId: string, resource: { url: string }) => () =>
    harness.refreshAssetUrl(environmentId, resource),
}));
vi.mock("expo-image", () => ({ Image: { getCachePathAsync: harness.cachePath } }));
vi.mock("../../lib/localAttachmentPreview", () => ({ loadLocalAttachmentPreview: vi.fn() }));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAndShareAttachment: harness.share,
  downloadAttachmentForPreview: harness.download,
  nativeViewerErrorMessage: () => "",
  shareLocalAttachment: vi.fn(),
}));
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
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("react-native-pdf-jsi", () => ({
  default: () => <p>Project manual</p>,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    constructor(readonly uri: string) {}
    open() {
      const bytes = this.uri.startsWith("file:///cache/png")
        ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        : new TextEncoder().encode(this.uri.startsWith("file:///cache/svg") ? "<svg>" : "%PDF-");
      return { readBytes: () => bytes, close: () => {} };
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
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock("react-native-image-viewing", () => ({
  default: function ImageViewing(props: {
    images: readonly { uri?: string }[];
    imageIndex: number;
    HeaderComponent?: ComponentType<{ imageIndex: number }>;
  }) {
    useState(() => harness.mounts++);
    harness.previews.push({
      kind: "image",
      images: props.images,
      selectedIndex: props.imageIndex,
    });
    const [index, setIndex] = useState(props.imageIndex);
    const Header = props.HeaderComponent;
    if (!Header) return null;
    return (
      <>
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

it("opens what the thread already downloaded only for the revision the server names", async () => {
  const file = (path: string): FilePreviewItem => ({
    kind: "image",
    environmentId,
    resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path },
  });
  const gallery = [file("/shot.png"), file("/not-shown.png"), file("/badge")];
  harness.refreshAssetUrl.mockImplementation(async () => "https://signed.test/image");
  harness.cachePath.mockImplementation(async (key) => {
    if (!key.includes("revision-1") || key.includes("not-shown")) return null;
    return key.includes("badge") ? "/cache/svg" : `/cache/png","1"]`;
  });
  const open = async (fileRevision: string) => {
    harness.fileRevision = fileRevision;
    await using _preview = await openGallery(gallery[0]!, gallery, true);
    const { images } = harness.previews.at(-1) as { images: readonly { uri?: string }[] };
    return images.map(({ uri }) => uri);
  };

  // Only a response's type tells that a file without an extension is an SVG.
  expect(await open("revision-1")).toEqual([
    "file:///cache/png%22%2C%221%22%5D",
    "https://signed.test/image",
    "https://signed.test/image",
  ]);
  expect(await open("revision-2")).toEqual(gallery.map(() => "https://signed.test/image"));
});
