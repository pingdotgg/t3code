import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { msg } from "gt-i18n";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { platformFetch } from "../../platform/globals.ts";
import { openUrl, randomUUID, t3Platform } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readAssetUrlState, useImageAssetUrlState } from "../../state/assets.ts";
import { confirmStoredAssetImage, storedAssetImage } from "../../ui/assetImages.ts";
import type { StoredImage } from "../../ui/storedImage.ts";
import { Button } from "../../ui/Button.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { ImageGalleryView } from "../../ui/ImageGalleryView.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  alert,
  confirmAlert,
  impactHaptic,
  mediaLibraryKind,
  previewCacheFile,
  saveToMediaLibrary,
  shareFile,
  shareUrl,
  showToast,
} from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";

export type ImageGalleryItem = {
  readonly title: string;
} & ({ readonly url: string } | { readonly resource: AssetResource });

/** A pinch-to-zoom image fitted to the screen below the navigation bar. */
export function FittedImage(props: {
  /** What the view loads: a signed URL, or the file of an image that is already on the phone. */
  readonly url: string | null;
}) {
  const insets = useSafeArea("left", "right", "top");
  const bottomInset = useBottomInset();
  return (
    <View
      layout={{
        flex: 1,
        paddingTop: insets.top + 8,
        paddingBottom: bottomInset + 8,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {props.url === null ? null : <ImageGalleryView urls={[props.url]} layout={{ flex: 1 }} />}
    </View>
  );
}

/** A file this app cannot draw: it opens in Safari or the share sheet from its signed URL. */
export function ExternalFilePreview(props: {
  readonly url: string | null;
  readonly icon: string;
  readonly title: string;
  readonly detail: string;
  /** Replaces Open in Safari with the caller's own way to open the file. */
  readonly onOpen?: () => void;
}) {
  const { url, onOpen } = props;
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  return (
    <View
      layout={{
        flex: 1,
        justifyContent: "center",
        gap: 16,
        alignItems: "center",
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <ListMessage icon={props.icon} title={props.title} detail={props.detail} />
      {url === null ? null : (
        <View layout={{ flexDirection: "row", gap: 12 }}>
          {onOpen ? (
            <Button
              label={m(msg({ context: "verb, opens a file" })`Open`)}
              icon="doc"
              tone="primary"
              onPress={onOpen}
            />
          ) : (
            <Button
              label={
                Platform.OS === "android" ? m(msg("Open in Browser")) : m(msg("Open in Safari"))
              }
              icon="safari"
              tone="primary"
              onPress={() => openUrl(url)}
            />
          )}
          <Button
            label={m(msg("Share"))}
            icon="square.and.arrow.up"
            onPress={() => shareUrl(url)}
          />
        </View>
      )}
    </View>
  );
}

/** What a card suggests for a file this app cannot draw. Android has no Safari. */
export function openElsewhereHint(resolve: MessageResolver): string {
  return Platform.OS === "android"
    ? resolve(msg("Open it in your browser or share it to another app."))
    : resolve(msg("Open it in Safari or share it to another app."));
}

const SYSTEM_VIEWER_MAX_BYTES = 50 * 1024 * 1024;

/**
 * apps/mobile's native document viewer: a file this app cannot draw is downloaded and handed to
 * Quick Look or another app. The native call reports no dismissal, so the screen stays behind it.
 */
export function SystemFilePreview(props: { readonly url: string | null; readonly name: string }) {
  const { url, name } = props;
  const m = useMessages();
  const [directory] = useState(() => `attachment-previews/${randomUUID()}`);
  const [state, setState] = useState<"opening" | "opened" | { readonly error: string | null }>(
    "opening",
  );
  const opening = state === "opening";
  const cached = useRef<string | null>(null);
  const path = `${directory}/${name.split(/[\\/]/).at(-1)?.trim() || "file"}`;
  useEffect(() => {
    if (!opening || url === null) return;
    const controller = new AbortController();
    void (async () => {
      try {
        // Open pressed again: the first download stays cached until this screen unmounts.
        // The directory holds only that file; its size is 0 once the system has evicted it.
        if (cached.current === path) {
          const size = await t3Platform()
            .cacheFilesSize(directory)
            .catch(() => 0);
          if (controller.signal.aborted) return;
          if (size > 0) {
            previewCacheFile(path, name);
            setState("opened");
            return;
          }
          cached.current = null;
        }
        const response = await platformFetch(url, { signal: controller.signal });
        if (!response.ok)
          throw new Error(m(msg("The file could not be loaded. Reconnect and try again.")));
        const bytes = await readBoundedResponseBytes(response, SYSTEM_VIEWER_MAX_BYTES, () =>
          controller.abort(),
        );
        if (bytes === null) {
          setState({ error: m(msg("This file is too large to preview.")) });
          return;
        }
        await t3Platform().writeCacheFileBytes(path, bytes.buffer);
        cached.current = path;
        if (controller.signal.aborted) return;
        previewCacheFile(path, name);
        setState("opened");
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        setState({ error: error instanceof Error ? error.message : null });
      }
    })();
    return () => controller.abort();
  }, [opening, url, directory, path, name, m]);
  useEffect(
    () => () =>
      void t3Platform()
        .removeCacheFiles(directory)
        .catch(() => undefined),
    [directory],
  );
  if (opening) return <ListMessage icon="ellipsis" title={m(msg("Opening in file viewer..."))} />;
  if (state !== "opened") {
    return (
      <ExternalFilePreview
        url={url}
        icon="exclamationmark.triangle"
        title={m(msg("Could not open document"))}
        detail={
          state.error ??
          m(
            msg(
              "No app on this device can show this format. Save or share it to open it elsewhere.",
            ),
          )
        }
      />
    );
  }
  return (
    <ExternalFilePreview
      url={url}
      icon="doc"
      title={name}
      detail={m(msg("This file opens in the file viewer."))}
      onOpen={() => setState("opening")}
    />
  );
}

export interface UrlMediaInfo {
  readonly name: string;
  readonly mimeType?: string | undefined;
}

const SHARE_FILE_MAX_BYTES = 50 * 1024 * 1024;
const SAVED_TOAST_MS = 2_500;
let savedToastTimer: ReturnType<typeof setTimeout> | undefined;
let androidShareSequence = 0;

const SHARE_EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/webm": ".webm",
  "video/x-matroska": ".mkv",
  "video/3gpp": ".3gp",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
};

export function inferMediaMimeType(name: string, url: string, mimeType?: string): string | null {
  const trimmed = mimeType?.trim() ?? "";
  if (/^(image|video)\//i.test(trimmed)) return trimmed;
  const fromName = imageMimeType({ name, mimeType: "" }) ?? videoMimeType({ name, mimeType: "" });
  if (fromName !== null) return fromName;
  try {
    const path = new URL(url).pathname;
    const fromUrl =
      imageMimeType({ name: path, mimeType: "" }) ?? videoMimeType({ name: path, mimeType: "" });
    if (fromUrl !== null) return fromUrl;
  } catch {}
  return trimmed.length > 0 ? trimmed : null;
}

function fileNameWithExtension(name: string, mimeType: string | null): string {
  const base = name.split(/[\\/]/).at(-1)?.trim() || "media";
  if (/\.[a-z0-9]{1,16}$/i.test(base) && !base.startsWith(".")) return base;
  const baseMime = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const ext = SHARE_EXTENSION_BY_MIME_TYPE[baseMime] ?? "";
  return `${base}${ext}`;
}

function shareFileNameForPlatform(fileName: string): string {
  if (Platform.OS !== "android") return fileName;
  const dot = fileName.lastIndexOf(".");
  const suffix = `-${Date.now()}-${++androidShareSequence}`;
  return dot > 0
    ? `${fileName.slice(0, dot)}${suffix}${fileName.slice(dot)}`
    : `${fileName}${suffix}`;
}

export async function saveMediaUrlToLibrary(
  url: string,
  media: UrlMediaInfo,
  resolve: MessageResolver,
): Promise<boolean> {
  const mimeType = inferMediaMimeType(media.name, url, media.mimeType);
  const libraryKind = mimeType ? mediaLibraryKind(mimeType) : null;
  if (libraryKind === null || mimeType === null) return false;
  const folder = libraryKind === "video" ? "Movies/T3 Code" : "Pictures/T3 Code";
  const toastMessage = Platform.OS === "android" ? resolve(msg`Saved to ${{ folder }}`) : "";
  try {
    await saveToMediaLibrary(
      url,
      mimeType,
      fileNameWithExtension(media.name, mimeType),
      toastMessage,
    );
    impactHaptic();
    if (Platform.OS === "ios") {
      clearTimeout(savedToastTimer);
      const dismiss = showToast({
        message: resolve(msg("Saved to Photos")),
        actionTitle: "",
        onAction: () => {},
        onDismiss: () => {
          clearTimeout(savedToastTimer);
        },
      });
      savedToastTimer = setTimeout(dismiss, SAVED_TOAST_MS);
    }
    return true;
  } catch (error: unknown) {
    alert(
      libraryKind === "video"
        ? resolve(msg("Could not save video"))
        : resolve(msg("Could not save image")),
      error instanceof Error ? error.message : resolve(msg("Try again.")),
    );
    return false;
  }
}

async function confirmShareLinkForLargeVideo(url: string, resolve: MessageResolver): Promise<void> {
  const confirmed = await confirmAlert({
    title: resolve(msg("Video is too large to share as a file")),
    message:
      Platform.OS === "ios"
        ? resolve(
            msg(
              "Videos over 50 MB cannot be shared directly. Save it to Photos instead, or share a temporary link (recipients must be able to reach this server).",
            ),
          )
        : resolve(
            msg(
              "Videos over 50 MB cannot be shared directly. Save it to your device instead, or share a temporary link (recipients must be able to reach this server).",
            ),
          ),
    confirmTitle: resolve(msg("Share link")),
  });
  if (confirmed) shareUrl(url);
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  abort: () => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let finished = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        received += value.byteLength;
        if (received > maxBytes) {
          abort();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      if (finished) reader.releaseLock();
      else void reader.cancel().catch(() => {});
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
}

export async function shareMediaUrl(
  url: string,
  media: UrlMediaInfo | undefined,
  resolve: MessageResolver,
): Promise<void> {
  if (media === undefined) {
    shareUrl(url);
    return;
  }
  const mimeType = inferMediaMimeType(media.name, url, media.mimeType);
  const fileName = fileNameWithExtension(media.name, mimeType);
  const controller = new AbortController();
  try {
    const response = await platformFetch(url, { signal: controller.signal });
    if (!response.ok)
      throw new Error(resolve(msg("The file could not be loaded. Reconnect and try again.")));
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > SHARE_FILE_MAX_BYTES) {
      controller.abort();
      void response.body?.cancel?.().catch(() => {});
      await confirmShareLinkForLargeVideo(url, resolve);
      return;
    }
    const bytes = await readBoundedResponseBytes(response, SHARE_FILE_MAX_BYTES, () =>
      controller.abort(),
    );
    if (bytes === null) {
      await confirmShareLinkForLargeVideo(url, resolve);
      return;
    }
    const shared = await shareFile(bytes, shareFileNameForPlatform(fileName));
    // On iOS `false` also means the user dismissed the share sheet; on Android it only reports failure.
    if (!shared && Platform.OS === "android") {
      throw new Error(resolve(msg("Try again.")));
    }
  } catch (error: unknown) {
    alert(
      resolve(msg("Could not share file")),
      error instanceof Error ? error.message : resolve(msg("Try again.")),
    );
  }
}

/** The menu items for a file's signed URL, like apps/mobile's media actions. */
export function urlMenuItems(url: string | null, resolve: MessageResolver, media?: UrlMediaInfo) {
  if (url === null) return [];
  const mimeType = media ? inferMediaMimeType(media.name, url, media.mimeType) : null;
  const libraryKind = mimeType ? mediaLibraryKind(mimeType) : null;
  const isVideo = mimeType !== null && mimeType.toLowerCase().startsWith("video/");
  const saveItem =
    libraryKind !== null && mimeType !== null && media !== undefined
      ? [
          {
            id: "save-to-library",
            title:
              libraryKind === "video" ? resolve(msg("Save video")) : resolve(msg("Save image")),
            icon: "tray.and.arrow.down",
            onPress: () => {
              void saveMediaUrlToLibrary(url, media, resolve);
            },
          },
        ]
      : [];
  return [
    ...saveItem,
    {
      id: "share",
      title:
        libraryKind !== null
          ? resolve(msg({ context: "verb, opens the system share sheet" })`Share`)
          : resolve(msg("Save or share")),
      icon: "square.and.arrow.up",
      onPress: () => {
        if (isVideo && media !== undefined) void shareMediaUrl(url, media, resolve);
        else shareUrl(url);
      },
    },
    {
      id: "open",
      title:
        Platform.OS === "android"
          ? resolve(msg("Open in Browser"))
          : resolve(msg("Open in Safari")),
      icon: "safari",
      onPress: () => openUrl(url),
    },
  ];
}

/**
 * Full-screen pinch-to-zoom image viewer and multi-image swipe gallery, matching RN's FilePreviewGallery.
 */
export function ImagePreviewScreen() {
  const params = useRoute().params as DetailRoutes["ImagePreview"];
  if ("items" in params) {
    if (params.items.length === 0) {
      return <ImagePreview title={params.title} url={null} source={null} />;
    }
    return (
      <GalleryPreview
        environmentId={params.environmentId}
        items={params.items}
        initialIndex={params.initialIndex ?? 0}
      />
    );
  }
  return "url" in params ? (
    <ImagePreview title={params.title} url={params.url} source={params.url} />
  ) : (
    <AssetImagePreview {...params} />
  );
}

interface ViewerImage {
  /** The signed URL, which the menu shares and opens. */
  readonly url: string;
  /** What the viewer loads: the file the thread stored, else a URL. Null until that is known. */
  readonly source: string | null;
}

interface ViewerSource {
  /** Of the first render with a URL, so that asking again does not follow a new object. */
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly stored: StoredImage | undefined;
  /** Undefined while a new mint is awaited, null to load whatever URL is current. */
  readonly fixed: string | null | undefined;
}

/**
 * An image for the Android viewer, null while it has no URL. A file that can change on the host
 * is loaded once a new mint reports the stored revision, and its source then stays as it is: the
 * view starts over when its source changes, which would undo the user's zoom and pan.
 */
function useViewerImage(environmentId: EnvironmentId, resource: AssetResource): ViewerImage | null {
  const state = useImageAssetUrlState(environmentId, resource);
  const [chosen, setChosen] = useState<ViewerSource | null>(null);
  let source = chosen;
  if (state._tag === "Success" && source === null) {
    const stored = storedAssetImage(environmentId, resource, state);
    source = {
      environmentId,
      resource,
      stored,
      fixed: stored === undefined ? null : stored.mutable ? undefined : stored.url,
    };
    setChosen(source);
  }
  useEffect(() => {
    const stored = chosen?.stored;
    if (chosen === null || stored === undefined) return;
    let current = true;
    void confirmStoredAssetImage(chosen.environmentId, chosen.resource, stored).then((file) => {
      if (!current) return;
      // The mint has reached the URL by now. The image that waited for it keeps that URL.
      const latest = readAssetUrlState(chosen.environmentId, chosen.resource);
      const url = stored.mutable && latest._tag === "Success" ? latest.url : null;
      setChosen({ ...chosen, stored: undefined, fixed: file ?? url });
    });
    return () => {
      current = false;
    };
  }, [chosen]);
  if (state._tag !== "Success" || source === null) return null;
  return {
    url: state.url,
    source: source.fixed === undefined ? null : (source.fixed ?? state.url),
  };
}

function AssetImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly resource: AssetResource;
}) {
  const image = useViewerImage(props.environmentId, props.resource);
  return (
    <ImagePreview title={props.title} url={image?.url ?? null} source={image?.source ?? null} />
  );
}

function inferredImageMimeType(title: string, url: string | null): string {
  return (
    imageMimeType({ name: title, mimeType: "" }) ??
    (url
      ? (imageMimeType({ name: url.split("?", 1)[0] ?? "", mimeType: "" }) ?? "image/png")
      : "image/png")
  );
}

/** Long press offers `urlMenuItems` for media in a feed, which shows no buttons of its own. */
export function MediaMenu(props: {
  readonly url: string;
  readonly media: UrlMediaInfo;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const actions = () => urlMenuItems(props.url, m, props.media);
  return (
    <ContextMenu
      items={() =>
        actions().map((action) => ({
          id: action.id,
          title: action.title,
          systemImage: action.icon,
        }))
      }
      onSelect={(id) =>
        actions()
          .find((action) => action.id === id)
          ?.onPress()
      }
    >
      {props.children}
    </ContextMenu>
  );
}

function ImagePreview(params: {
  readonly title: string;
  readonly url: string | null;
  /** What the viewer loads, which is `url` or the file of an image already on the phone. */
  readonly source: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { url } = params;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: params.title }}
        menu={{
          title: m(msg("Image")),
          items: urlMenuItems(url, m, {
            name: params.title,
            mimeType: inferredImageMimeType(params.title, url),
          }),
        }}
      />
      <FittedImage url={params.source} />
    </View>
  );
}

function ResolvedGalleryItemUrl(props: {
  readonly environmentId: EnvironmentId;
  readonly index: number;
  readonly resource: AssetResource;
  readonly onResolved: (index: number, url: string | null, source: string | null) => void;
}) {
  const image = useViewerImage(props.environmentId, props.resource);
  const url = image?.url ?? null;
  const source = image?.source ?? null;
  const { index, onResolved } = props;
  useEffect(() => {
    onResolved(index, url, source);
  }, [index, onResolved, url, source]);
  return null;
}

function GalleryPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly items: ReadonlyArray<ImageGalleryItem>;
  readonly initialIndex: number;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right", "top");
  const bottomInset = useBottomInset();
  const clampedInitial = Math.max(0, Math.min(props.items.length - 1, props.initialIndex));
  const [page, setPage] = useState(clampedInitial);
  // Per page its signed URL, and what it loads: for an image already on the phone, its file.
  const [resolved, setResolved] = useState(() =>
    props.items.map((item): { readonly url: string | null; readonly source: string | null } =>
      "url" in item ? { url: item.url, source: item.url } : { url: null, source: null },
    ),
  );
  const handleResolved = useCallback((index: number, url: string | null, source: string | null) => {
    setResolved((prev) => {
      if (prev[index]?.url === url && prev[index]?.source === source) return prev;
      const next = [...prev];
      next[index] = { url, source };
      return next;
    });
  }, []);

  const currentItem = props.items[page] ?? props.items[0];
  const currentUrl = resolved[page]?.url ?? null;
  const subtitle = props.items.length > 1 ? `${page + 1} / ${props.items.length}` : undefined;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {props.items.map((item, index) =>
        "resource" in item ? (
          <ResolvedGalleryItemUrl
            key={`${item.title}:${JSON.stringify(item.resource)}`}
            environmentId={props.environmentId}
            index={index}
            resource={item.resource}
            onResolved={handleResolved}
          />
        ) : null,
      )}
      <NavigationBar
        title={{
          text: currentItem?.title ?? m(msg("Image")),
          ...(subtitle === undefined ? {} : { subtitle }),
        }}
        menu={{
          title: m(msg("Image")),
          items: urlMenuItems(
            currentUrl,
            m,
            currentItem
              ? {
                  name: currentItem.title,
                  mimeType: inferredImageMimeType(currentItem.title, currentUrl),
                }
              : undefined,
          ),
        }}
      />
      <View
        layout={{
          flex: 1,
          paddingTop: insets.top + 8,
          paddingBottom: bottomInset + 8,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        <ImageGalleryView
          urls={resolved.map(({ source }) => source ?? "")}
          initialIndex={clampedInitial}
          onPageChange={setPage}
          layout={{ flex: 1 }}
        />
      </View>
    </View>
  );
}
