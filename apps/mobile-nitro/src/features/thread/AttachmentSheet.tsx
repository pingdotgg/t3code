import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  ACTIONS_TILE,
  CAMERA_TILE,
  SECRET_TILE,
  attachmentAddLabel,
  attachmentAddingLabel,
  attachmentDeniedNote,
  attachmentFullNotice,
  attachmentLimitedNote,
  attachmentPhotoAccessibilityLabel,
  beginDragSelection,
  beginExternal,
  buildPhotoSheetTiles,
  buildSourceSheetLayout,
  countSelectedMedia,
  endExternal,
  enterFullCamera,
  exitFullCamera,
  flipFacing,
  formatVideoDuration,
  gridForWidth,
  initialSheetMode,
  isCameraLive,
  keepAvailable,
  limitedAccessCardCopy,
  photoAccessActions,
  photoAccessOf,
  selectionLimit,
  shouldBeginPhotoDragSelection,
  shouldShowLimitedAccessCard,
  showsRecents,
  toggleSelection,
  updateDragSelection,
  withSelected,
  type CameraAccess,
  type CameraPosition,
  type CameraState,
  type DragSelectionSession,
  type ExternalSource,
  type FeedPhoto,
  type PhotoAccess,
  type PhotoAccessAction,
  type PhotoSheetTile,
  type PhotosAccess,
  type SheetMode,
} from "@t3tools/client-runtime/attachment-picker";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  CameraPreviewView,
  PhotoGridDragView,
  PhotoThumbnailView,
  T3UIKit,
  type AttachmentPickResult,
  type PickedAttachment,
} from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform } from "nitro-ui-core";
import {
  Image,
  List,
  ListDataSource,
  type ListRenderers,
  registerView,
  renderRoot,
  type SharedViewProps,
  Text,
  useRootContext,
  View,
  ViewController,
  viewPropsSetters,
} from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { discardAttachmentFiles } from "../../state/attachmentCache.ts";
import {
  appendAttachmentPickResult,
  buildAttachmentPickerOptions,
  readDraftAttachments,
} from "../../state/composerAttachments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";

interface PhotoThumbnailProps extends SharedViewProps {
  photoId?: string;
}

interface PhotoGridDragProps extends SharedViewProps {
  dragEnabled?: boolean;
  columns?: number;
  tileSize?: number;
  gap?: number;
  leadingCount?: number;
  photoCount?: number;
  contentInsetLeft?: number;
  contentInsetTop?: number;
  bottomAutoScrollInset?: number;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    AttachmentCameraPreview: { view: CameraPreviewView; props: SharedViewProps };
    AttachmentPhotoThumbnail: { view: PhotoThumbnailView; props: PhotoThumbnailProps };
    AttachmentPhotoGridDrag: { view: PhotoGridDragView; props: PhotoGridDragProps };
  }
}

const NativeCameraPreview = registerView(
  "AttachmentCameraPreview",
  () => new CameraPreviewView(),
  viewPropsSetters,
);

const NativePhotoThumbnail = registerView(
  "AttachmentPhotoThumbnail",
  () => new PhotoThumbnailView(),
  {
    ...viewPropsSetters,
    photoId: (view, value) => {
      view.photoId = value ?? "";
    },
  },
);

const NativePhotoGridDrag = registerView("AttachmentPhotoGridDrag", () => new PhotoGridDragView(), {
  ...viewPropsSetters,
  dragEnabled: (view, value) => {
    view.dragEnabled = value ?? false;
  },
  columns: (view, value) => {
    view.columns = value ?? 3;
  },
  tileSize: (view, value) => {
    view.tileSize = value ?? 0;
  },
  gap: (view, value) => {
    view.gap = value ?? 2;
  },
  leadingCount: (view, value) => {
    view.leadingCount = value ?? 0;
  },
  photoCount: (view, value) => {
    view.photoCount = value ?? 0;
  },
  contentInsetLeft: (view, value) => {
    view.contentInsetLeft = value ?? 0;
  },
  contentInsetTop: (view, value) => {
    view.contentInsetTop = value ?? 2;
  },
  bottomAutoScrollInset: (view, value) => {
    view.bottomAutoScrollInset = value ?? 16;
  },
});

interface SheetTarget {
  readonly session: number;
  readonly draftKey: string;
  readonly environmentId: EnvironmentId;
  readonly supportsFiles: boolean;
  readonly readExistingCount: () => number;
  readonly onAddSecret?: (() => void) | undefined;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheetController: ViewController | undefined;
let nativeKit: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (nativeKit ??= new T3UIKit());

const GAP = 2;
const PAGE_SIZE = 60;
const HEADER_CONTROL = 44;
const FOOT_HEIGHT = 48;
const CAMERA_OFF: CameraState = { status: "off", position: "back", canFlip: false, reason: null };

function normalizePhotosAccess(raw: string): PhotosAccess {
  switch (raw) {
    case "all":
    case "limited":
    case "denied":
    case "restricted":
    case "undetermined":
    case "unavailable":
      return raw;
    default:
      return "unavailable";
  }
}

function normalizeCameraAccess(raw: string): CameraAccess {
  switch (raw) {
    case "granted":
    case "denied":
    case "restricted":
    case "undetermined":
    case "unavailable":
      return raw;
    default:
      return "unavailable";
  }
}

/** Opens the unified ergonomic Attach sheet directly on tap of `+`. */
export function openAttachmentSheet(input: Omit<SheetTarget, "session">): void {
  const target = { ...input, session: ++sessions };
  appAtomRegistry.set(sheetTargetAtom, target);
  uikit().dismiss();
  if (sheetController === undefined) {
    sheetController = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetHost />
      </RegistryContext.Provider>,
      sheetController,
    );
  }
  uikit().presentSheet(
    sheetController,
    "",
    "",
    false,
    () => {},
    () => {
      uikit().stopAttachmentCamera();
      uikit().setOnPhotoLibraryChange(undefined);
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
    },
  );
}

function SheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <SheetBody key={target.session} target={target} />;
}

const capturedLoaders = new Map<string, ImageLoader>();
function capturedImageLoader(cachePath: string): ImageLoader {
  const cached = capturedLoaders.get(cachePath);
  if (cached !== undefined) return cached;
  if (capturedLoaders.size >= 60) capturedLoaders.delete(capturedLoaders.keys().next().value!);
  const loader = new ImageLoader(() => t3Platform().readCacheFileBytes(cachePath), {
    allowCaching: true,
  });
  capturedLoaders.set(cachePath, loader);
  return loader;
}

function createSheetWidthStore(viewController: ReturnType<typeof useRootContext>) {
  const read = () => {
    const width = viewController.view.getFrame().width;
    return width > 0 ? width : 390;
  };
  let last = read();
  return {
    getSnapshot: () => {
      const next = read();
      if (next !== last) last = next;
      return last;
    },
    subscribe: (onChange: () => void) => {
      const sub = viewController.addOnSizeChangedListener(() => {
        const next = read();
        if (next !== last) {
          last = next;
          onChange();
        }
      });
      return () => sub.remove();
    },
  };
}

function useSheetWidth(): number {
  const viewController = useRootContext();
  const store = useMemo(() => createSheetWidthStore(viewController), [viewController]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

interface CapturedItem {
  readonly id: string;
  readonly createdAt: number;
  readonly attachment: PickedAttachment;
}

interface GridRowData {
  readonly kind: "row";
  readonly tiles: readonly PhotoSheetTile[];
  readonly side: number;
  readonly cameraAccess: CameraAccess;
  readonly cameraRunning: boolean;
  readonly canScan: boolean;
  readonly supportsFiles: boolean;
  readonly isBusy: boolean;
  readonly limit: number;
  readonly selection: readonly string[];
  readonly onExpandCamera: () => void;
  readonly onCapture: () => void;
  readonly onScan: () => void;
  readonly onFiles: () => void;
  readonly onSecret: () => void;
  readonly onTogglePhoto: (id: string) => void;
}

type GridBlocks = {
  row: GridRowData;
  loadMore: {
    readonly kind: "loadMore";
    readonly onLoad: () => void;
  };
  limitedCard: {
    readonly kind: "limitedCard";
    readonly hasLibrary: boolean;
    readonly allowVideos: boolean;
  };
};

function LoadMorePhotosCell(props: { readonly onLoad: () => void }) {
  useEffect(() => {
    props.onLoad();
  }, [props]);
  return <View layout={{ height: 1 }} />;
}

function GridRowCell(props: { readonly data: GridRowData }) {
  const { data } = props;
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();

  return (
    <View layout={{ flexDirection: "row", gap: GAP, paddingBottom: GAP }}>
      {data.tiles.map((tile) => {
        const tileSide = data.side;
        if (tile === CAMERA_TILE) {
          return (
            <View
              key="camera"
              layout={{ width: tileSide, height: tileSide, overflow: "hidden" }}
              style={{ background: "#000000" }}
            >
              {data.cameraAccess === "granted" ? (
                <NativeCameraPreview
                  layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                />
              ) : null}
              {data.cameraRunning ? (
                <>
                  <Pressable
                    onPress={data.onExpandCamera}
                    accessibilityTitle={m(msg("Expand Camera"))}
                    layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  />
                  <View
                    isUserInteractionEnabled={false}
                    layout={{
                      position: "absolute",
                      top: 6,
                      right: 6,
                      width: 24,
                      height: 24,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    style={{ background: "rgba(0, 0, 0, 0.45)", cornerRadius: 12 }}
                  >
                    <Icon name="arrow.up.left.and.arrow.down.right" size={12} color="#ffffff" />
                  </View>
                  <View
                    layout={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: 10,
                      alignItems: "center",
                    }}
                  >
                    <Pressable
                      onPress={data.onCapture}
                      disabled={data.isBusy}
                      accessibilityTitle={m(msg("Take Photo"))}
                      layout={{
                        width: 44,
                        height: 44,
                        borderWidth: 3,
                        padding: 3,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{ borderColor: "#ffffff", cornerRadius: 22 }}
                    >
                      <View
                        layout={{ width: 32, height: 32 }}
                        style={{ background: "#ffffff", cornerRadius: 16 }}
                      />
                    </Pressable>
                  </View>
                </>
              ) : data.cameraAccess === "denied" ? (
                <Pressable
                  onPress={() => t3Platform().openAppSettings()}
                  accessibilityTitle={m(msg("Open Settings"))}
                  layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}
                >
                  <Icon name="slash.circle" size={22} color="#ffffff" />
                  <Text fontSize={12} fontWeight="medium" color="#ffffff">
                    {m(msg("Camera Off"))}
                  </Text>
                </Pressable>
              ) : (
                <View
                  isUserInteractionEnabled={false}
                  layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}
                >
                  <Icon
                    name={data.cameraAccess === "granted" ? "camera" : "slash.circle"}
                    size={22}
                    color="#ffffff"
                  />
                  <Text fontSize={12} fontWeight="medium" color="#ffffff">
                    {data.cameraAccess === "unavailable"
                      ? m(msg("No Camera"))
                      : data.cameraAccess === "restricted"
                        ? m(msg("Camera Off"))
                        : m(msg("Camera"))}
                  </Text>
                </View>
              )}
            </View>
          );
        }
        if (tile === ACTIONS_TILE) {
          const split = data.canScan && data.supportsFiles;
          return (
            <View
              key="actions"
              layout={{ width: tileSide, height: tileSide, gap: split ? GAP : 0 }}
            >
              {data.canScan ? (
                <Pressable
                  onPress={data.onScan}
                  disabled={data.isBusy}
                  accessibilityTitle={m(msg("Scan Document"))}
                  layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 4 }}
                  style={{ background: theme.secondaryFill }}
                >
                  <Icon name="doc.viewfinder" size={split ? 18 : 24} color={theme.foreground} />
                  <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                    {m(msg({ context: "verb, scan a paper document with the camera" })`Scan`)}
                  </Text>
                </Pressable>
              ) : null}
              {data.supportsFiles ? (
                <Pressable
                  onPress={data.onFiles}
                  disabled={data.isBusy}
                  accessibilityTitle={m(msg("Choose Files"))}
                  layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 4 }}
                  style={{ background: theme.secondaryFill }}
                >
                  <Icon name="folder" size={split ? 18 : 24} color={theme.foreground} />
                  <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                    {m(msg({ context: "noun, button opening the files picker" })`Files`)}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        }
        if (tile === SECRET_TILE) {
          return (
            <Pressable
              key="secret"
              onPress={data.onSecret}
              disabled={data.isBusy}
              accessibilityTitle={m(msg("Add Secret"))}
              layout={{
                width: tileSide,
                height: tileSide,
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
              }}
              style={{ background: theme.secondaryFill }}
            >
              <Icon name="lock" size={24} color={theme.foreground} />
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {m(msg({ context: "noun, button opening the add secret sheet" })`Secret`)}
              </Text>
            </Pressable>
          );
        }
        const order = data.selection.indexOf(tile.id) + 1;
        const selected = order > 0;
        const isVideo = tile.mediaType === "video";
        const durationLabel = isVideo ? formatVideoDuration(tile.duration) || "0:00" : "";
        return (
          <Pressable
            key={tile.id}
            onPress={() => data.onTogglePhoto(tile.id)}
            accessibilityTitle={attachmentPhotoAccessibilityLabel(tile, locale, m)}
            layout={{ width: tileSide, height: tileSide, overflow: "hidden" }}
            style={{ background: theme.secondaryFill }}
          >
            {tile.uri ? (
              <Image
                image={capturedImageLoader(tile.uri)}
                resizeMode="cover"
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              />
            ) : (
              <NativePhotoThumbnail
                photoId={tile.id}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              />
            )}
            {selected ? (
              <View
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                style={{ background: "rgba(0, 0, 0, 0.2)" }}
              />
            ) : null}
            {isVideo ? (
              <View
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  right: 5,
                  bottom: 5,
                  paddingLeft: 5,
                  paddingRight: 5,
                  paddingTop: 2,
                  paddingBottom: 2,
                }}
                style={{ background: "rgba(0, 0, 0, 0.65)", cornerRadius: 4 }}
              >
                <Text fontSize={11} fontWeight="semibold" color="#ffffff" iosRenderer="label">
                  {durationLabel}
                </Text>
              </View>
            ) : null}
            {data.limit > 1 ? (
              <View
                isUserInteractionEnabled={false}
                layout={{
                  position: "absolute",
                  top: 6,
                  right: 6,
                  width: 24,
                  height: 24,
                  borderWidth: 2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{
                  borderColor: "#ffffff",
                  background: selected ? theme.primary : "rgba(0, 0, 0, 0.25)",
                  cornerRadius: 12,
                }}
              >
                {selected ? (
                  <Text fontSize={12} fontWeight="semibold" color="#ffffff" iosRenderer="label">
                    {String(order)}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

function LimitedAccessCardCell(props: {
  readonly hasLibrary: boolean;
  readonly allowVideos: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const copy = limitedAccessCardCopy(
    { hasLibrary: props.hasLibrary, allowVideos: props.allowVideos },
    m,
  );
  return (
    <View layout={{ paddingTop: 20, paddingLeft: 16, paddingRight: 16, alignItems: "center" }}>
      <View
        layout={{
          width: "100%",
          maxWidth: 420,
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 20,
          paddingBottom: 20,
          alignItems: "center",
          gap: 8,
          borderWidth: 1,
        }}
        style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 20 }}
      >
        <Icon name="checkmark.shield" size={22} color={theme.muted} />
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground} iosRenderer="label">
          {copy.title}
        </Text>
        <Text fontSize={13} lineHeight={18} color={theme.muted}>
          {copy.body}
        </Text>
        <Pressable
          onPress={() => uikit().presentLimitedLibraryPicker()}
          accessibilityTitle={copy.action}
          layout={{
            alignSelf: "stretch",
            minHeight: 44,
            marginTop: 8,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
          }}
          style={{
            background: theme.secondaryFill,
            borderColor: theme.borderSubtle,
            cornerRadius: 22,
          }}
        >
          <Text fontSize={14} fontWeight="semibold" color={theme.foreground} iosRenderer="label">
            {copy.action}
          </Text>
        </Pressable>
        {copy.caption ? (
          <Text fontSize={12} color={theme.muted}>
            {copy.caption}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const GRID_RENDERERS: ListRenderers<GridBlocks> = {
  row: ({ item }) => <GridRowCell data={item.data} />,
  loadMore: ({ item }) => <LoadMorePhotosCell onLoad={item.data.onLoad} />,
  limitedCard: ({ item }) => (
    <LimitedAccessCardCell hasLibrary={item.data.hasLibrary} allowVideos={item.data.allowVideos} />
  ),
};

function FullCameraView(props: {
  readonly insets: { readonly left: number; readonly right: number; readonly bottom: number };
  readonly isBusy: boolean;
  readonly supportsFiles: boolean;
  readonly cameraAccess: CameraAccess;
  readonly cameraState: CameraState;
  readonly notice: string | null;
  readonly onBack: () => void;
  readonly onLibrary: () => void;
  readonly onCapture: () => void;
  readonly onFlip: () => void;
  readonly onRecordVideo: () => void;
}) {
  const m = useMessages();
  const canRecordVideo =
    props.supportsFiles &&
    props.cameraAccess !== "unavailable" &&
    props.cameraAccess !== "restricted";
  return (
    <View layout={{ flex: 1 }} style={{ background: "#000000" }}>
      <NativeCameraPreview
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      />
      <View
        layout={{
          position: "absolute",
          top: 16,
          left: Math.max(0, props.insets.left) + 16,
        }}
      >
        <Pressable
          onPress={props.onBack}
          accessibilityTitle={m(msg("Back"))}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          style={{ background: "rgba(0, 0, 0, 0.45)", cornerRadius: 22 }}
        >
          <Icon name="chevron.left" size={20} color="#ffffff" />
        </Pressable>
      </View>
      {canRecordVideo ? (
        <View
          layout={{
            position: "absolute",
            top: 16,
            right: Math.max(0, props.insets.right) + 16,
          }}
        >
          <Pressable
            onPress={props.onRecordVideo}
            disabled={props.isBusy}
            accessibilityTitle={m(msg("Record Video"))}
            layout={{
              minHeight: 44,
              paddingLeft: 14,
              paddingRight: 14,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
            style={{ background: "rgba(0, 0, 0, 0.45)", cornerRadius: 22 }}
          >
            <Icon name="video" size={18} color="#ffffff" />
            <Text fontSize={12} fontWeight="medium" color="#ffffff" iosRenderer="label">
              {m(msg({ context: "noun, button opening the video recorder" })`Video`)}
            </Text>
          </Pressable>
        </View>
      ) : null}
      <View
        layout={{
          position: "absolute",
          left: Math.max(0, props.insets.left),
          right: Math.max(0, props.insets.right),
          bottom: Math.max(props.insets.bottom, 16) + 8,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-around",
        }}
      >
        <Pressable
          onPress={props.onLibrary}
          accessibilityTitle={m(msg("Photos"))}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
          style={{ background: "rgba(0, 0, 0, 0.45)", cornerRadius: 22 }}
        >
          <Icon name="photo.on.rectangle.angled" size={20} color="#ffffff" />
        </Pressable>
        <Pressable
          onPress={props.onCapture}
          disabled={props.isBusy || props.cameraState.status !== "running"}
          accessibilityTitle={m(msg("Take Photo"))}
          layout={{
            width: 72,
            height: 72,
            borderWidth: 3,
            padding: 4,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ borderColor: "#ffffff", cornerRadius: 36 }}
        >
          <View
            layout={{ width: 58, height: 58 }}
            style={{ background: "#ffffff", cornerRadius: 29 }}
          />
        </Pressable>
        {props.cameraState.canFlip ? (
          <Pressable
            onPress={props.onFlip}
            accessibilityTitle={m(msg("Flip Camera"))}
            layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
            style={{ background: "rgba(0, 0, 0, 0.45)", cornerRadius: 22 }}
          >
            <Icon name="camera.rotate" size={20} color="#ffffff" />
          </Pressable>
        ) : (
          <View layout={{ width: 44, height: 44 }} />
        )}
      </View>
      {props.notice ? (
        <View
          layout={{
            position: "absolute",
            top: 72,
            left: 24,
            right: 24,
            alignItems: "center",
          }}
        >
          <View
            layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 8, paddingBottom: 8 }}
            style={{ background: "rgba(0, 0, 0, 0.65)", cornerRadius: 16 }}
          >
            <Text fontSize={13} color="#ffffff">
              {props.notice}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

function SourceSheetView(props: {
  readonly insets: { readonly left: number; readonly right: number; readonly bottom: number };
  readonly safeWidth: number;
  readonly canScan: boolean;
  readonly supportsFiles: boolean;
  readonly canAddSecret: boolean;
  readonly cameraAccess: CameraAccess;
  readonly cameraState: CameraState;
  readonly isBusy: boolean;
  readonly notice: string | null;
  readonly onClose: () => void;
  readonly onExpandCamera: () => void;
  readonly onCapture: () => void;
  readonly onScan: () => void;
  readonly onFiles: () => void;
  readonly onLibrary: () => void;
  readonly onSecret: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const layout = buildSourceSheetLayout({
    showActionsTile: props.canScan || props.supportsFiles,
    showSecretTile: props.canAddSecret,
  });
  const gap = 10;
  const side = Math.max(
    96,
    (props.safeWidth - 32 - gap * (layout.rowTiles.length - 1)) / layout.rowTiles.length,
  );
  return (
    <View
      layout={{
        flex: 1,
        paddingLeft: Math.max(0, props.insets.left) + 16,
        paddingRight: Math.max(0, props.insets.right) + 16,
        paddingTop: 12,
        paddingBottom: Math.max(props.insets.bottom, 20),
        gap: 12,
      }}
      style={{ background: theme.sheet }}
    >
      <View
        layout={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
      >
        <Pressable
          onPress={props.onClose}
          accessibilityTitle={m(msg("Close"))}
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={18} color={theme.foreground} />
        </Pressable>
        <Text fontSize={16} fontWeight="semibold" color={theme.foreground} iosRenderer="label">
          {m(msg({ context: "verb, sheet title for attaching photos and files" })`Attach`)}
        </Text>
        <View layout={{ width: 44, height: 44 }} />
      </View>
      <View layout={{ flexDirection: "row", gap }}>
        {layout.rowTiles.map((tile) => {
          if (tile === "camera") {
            const cameraBlocked =
              props.cameraAccess === "denied" ||
              props.cameraAccess === "restricted" ||
              props.cameraAccess === "unavailable";
            return (
              <View
                key="camera"
                layout={{ width: side, height: side, overflow: "hidden" }}
                style={{ background: "#000000", cornerRadius: 16 }}
              >
                {props.cameraAccess === "granted" ? (
                  <NativeCameraPreview
                    layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                  />
                ) : null}
                {props.cameraAccess === "denied" ? (
                  <Pressable
                    onPress={() => t3Platform().openAppSettings()}
                    accessibilityTitle={m(msg("Open Settings"))}
                    layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}
                  >
                    <Icon name="slash.circle" size={22} color="#ffffff" />
                    <Text fontSize={12} fontWeight="medium" color="#ffffff">
                      {m(msg("Camera Off"))}
                    </Text>
                    <Text fontSize={11} fontWeight="semibold" color="#ffffff">
                      {m(msg("Settings"))}
                    </Text>
                  </Pressable>
                ) : cameraBlocked ? (
                  <View
                    isUserInteractionEnabled={false}
                    layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}
                  >
                    <Icon name="slash.circle" size={22} color="#ffffff" />
                    <Text fontSize={12} fontWeight="medium" color="#ffffff">
                      {props.cameraAccess === "unavailable"
                        ? m(msg("No Camera"))
                        : m(msg("Camera Off"))}
                    </Text>
                  </View>
                ) : props.cameraState.status === "running" ? (
                  <>
                    <Pressable
                      onPress={props.onExpandCamera}
                      accessibilityTitle={m(msg("Expand Camera"))}
                      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                    />
                    <View
                      layout={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        bottom: 10,
                        alignItems: "center",
                      }}
                    >
                      <Pressable
                        onPress={props.onCapture}
                        disabled={props.isBusy}
                        accessibilityTitle={m(msg("Take Photo"))}
                        layout={{
                          width: 44,
                          height: 44,
                          borderWidth: 3,
                          padding: 3,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                        style={{ borderColor: "#ffffff", cornerRadius: 22 }}
                      >
                        <View
                          layout={{ width: 32, height: 32 }}
                          style={{ background: "#ffffff", cornerRadius: 16 }}
                        />
                      </Pressable>
                    </View>
                  </>
                ) : (
                  <View
                    isUserInteractionEnabled={false}
                    layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 6 }}
                  >
                    <Icon name="camera" size={22} color="#ffffff" />
                    <Text fontSize={12} fontWeight="medium" color="#ffffff">
                      {m(msg("Camera"))}
                    </Text>
                  </View>
                )}
              </View>
            );
          }
          if (tile === "actions") {
            const split = props.canScan && props.supportsFiles;
            return (
              <View
                key="actions"
                layout={{ width: side, height: side, gap: split ? 2 : 0, overflow: "hidden" }}
                style={{ cornerRadius: 16 }}
              >
                {props.canScan ? (
                  <Pressable
                    onPress={props.onScan}
                    disabled={props.isBusy}
                    accessibilityTitle={m(msg("Scan Document"))}
                    layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 4 }}
                    style={{ background: theme.secondaryFill }}
                  >
                    <Icon name="doc.viewfinder" size={split ? 18 : 24} color={theme.foreground} />
                    <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                      {m(msg({ context: "verb, scan a paper document with the camera" })`Scan`)}
                    </Text>
                  </Pressable>
                ) : null}
                {props.supportsFiles ? (
                  <Pressable
                    onPress={props.onFiles}
                    disabled={props.isBusy}
                    accessibilityTitle={m(msg("Choose Files"))}
                    layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 4 }}
                    style={{ background: theme.secondaryFill }}
                  >
                    <Icon name="folder" size={split ? 18 : 24} color={theme.foreground} />
                    <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                      {m(msg({ context: "noun, button opening the files picker" })`Files`)}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          }
          return (
            <Pressable
              key="photos"
              onPress={props.onLibrary}
              disabled={props.isBusy}
              accessibilityTitle={m(
                msg({ context: "noun, button opening the system photo picker" })`Photos`,
              )}
              layout={{
                width: side,
                height: side,
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
              }}
              style={{ background: theme.secondaryFill, cornerRadius: 16 }}
            >
              <Icon name="photo.on.rectangle.angled" size={24} color={theme.foreground} />
              <Text fontSize={12} fontWeight="medium" color={theme.foreground}>
                {m(msg({ context: "noun, button opening the system photo picker" })`Photos`)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {layout.showSecretRow ? (
        <Pressable
          onPress={props.onSecret}
          disabled={props.isBusy}
          accessibilityTitle={m(msg("Add Secret"))}
          layout={{
            minHeight: 52,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
          }}
          style={{ background: theme.secondaryFill, cornerRadius: 16 }}
        >
          <Icon name="lock" size={18} color={theme.foreground} />
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg({ context: "noun, button opening the add secret sheet" })`Secret`)}
          </Text>
        </Pressable>
      ) : null}
      {props.isBusy ? <ActivityIndicator /> : null}
      {props.notice ? (
        <Text fontSize={13} color={theme.muted}>
          {props.notice}
        </Text>
      ) : null}
    </View>
  );
}

function PhotoGridSheetView(props: {
  readonly insets: { readonly left: number; readonly right: number; readonly bottom: number };
  readonly safeWidth: number;
  readonly photos: readonly FeedPhoto[];
  readonly photosLoaded: boolean;
  readonly hasMoreRecents: boolean;
  readonly recentsLimit: number;
  readonly photoAccess: PhotoAccess | null;
  readonly photoActions: readonly PhotoAccessAction[];
  readonly cameraAccess: CameraAccess;
  readonly cameraRunning: boolean;
  readonly canScan: boolean;
  readonly supportsFiles: boolean;
  readonly canAddSecret: boolean;
  readonly isBusy: boolean;
  readonly limit: number;
  readonly selection: readonly string[];
  readonly notice: string | null;
  readonly onClose: () => void;
  readonly onLibrary: () => void;
  readonly onExpandCamera: () => void;
  readonly onCapture: () => void;
  readonly onScan: () => void;
  readonly onFiles: () => void;
  readonly onSecret: () => void;
  readonly onTogglePhoto: (id: string) => void;
  readonly onBeginDragSelect: (anchorIndex: number, currentIndex: number) => void;
  readonly onUpdateDragSelect: (currentIndex: number) => void;
  readonly onEndDragSelect: () => void;
  readonly onLoadMore: () => void;
  readonly onAttachSelected: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const showActionsTile = props.canScan || props.supportsFiles;
  const { columns, side } = gridForWidth(Math.max(300, props.safeWidth), { gap: GAP });
  const tiles = useMemo(
    () =>
      buildPhotoSheetTiles(props.photos, {
        showActionsTile,
        showSecretTile: props.canAddSecret,
      }),
    [props.photos, showActionsTile, props.canAddSecret],
  );
  const showLimitedCard = shouldShowLimitedAccessCard({
    hasManageAction: props.photoActions.includes("manage"),
    tileCount: tiles.length,
    columns,
    photosLoaded: props.photosLoaded,
  });

  const [dataSource] = useState(
    () =>
      new ListDataSource<GridBlocks>({
        isContentEqualByType: {
          row: () => false,
          loadMore: () => true,
          limitedCard: (a, b) =>
            a.data.hasLibrary === b.data.hasLibrary && a.data.allowVideos === b.data.allowVideos,
        },
      }),
  );

  const { onExpandCamera, onCapture, onScan, onFiles, onSecret, onTogglePhoto, onLoadMore } = props;

  useEffect(() => {
    const items: Array<
      | { type: "row"; key: string; data: GridBlocks["row"] }
      | { type: "loadMore"; key: string; data: GridBlocks["loadMore"] }
      | { type: "limitedCard"; key: string; data: GridBlocks["limitedCard"] }
    > = [];
    for (let index = 0; index < tiles.length; index += columns) {
      const slice = tiles.slice(index, index + columns);
      items.push({
        type: "row",
        key: `row-${index}-${slice.map((t) => (typeof t === "string" ? t : t.id)).join(",")}`,
        data: {
          kind: "row",
          tiles: slice,
          side,
          cameraAccess: props.cameraAccess,
          cameraRunning: props.cameraRunning,
          canScan: props.canScan,
          supportsFiles: props.supportsFiles,
          isBusy: props.isBusy,
          limit: props.limit,
          selection: props.selection,
          onExpandCamera,
          onCapture,
          onScan,
          onFiles,
          onSecret,
          onTogglePhoto,
        },
      });
    }
    if (props.hasMoreRecents) {
      items.push({
        type: "loadMore",
        key: `load-more-${props.recentsLimit}`,
        data: {
          kind: "loadMore",
          onLoad: onLoadMore,
        },
      });
    }
    if (showLimitedCard) {
      items.push({
        type: "limitedCard",
        key: "limited-card",
        data: {
          kind: "limitedCard",
          hasLibrary: props.photoActions.includes("library"),
          allowVideos: props.supportsFiles,
        },
      });
    }
    dataSource.replaceData(items);
  }, [
    tiles,
    columns,
    side,
    showLimitedCard,
    props.photoActions,
    props.cameraAccess,
    props.cameraRunning,
    props.canScan,
    props.supportsFiles,
    props.isBusy,
    props.limit,
    props.selection,
    props.hasMoreRecents,
    props.recentsLimit,
    onExpandCamera,
    onCapture,
    onScan,
    onFiles,
    onSecret,
    onTogglePhoto,
    onLoadMore,
    dataSource,
  ]);

  const footBottom = Math.max(props.insets.bottom, 16);
  const showFoot = props.selection.length > 0 || props.isBusy || props.notice !== null;
  const counts = countSelectedMedia(props.selection, props.photos);
  const actionLabel = props.isBusy
    ? attachmentAddingLabel(null, m)
    : attachmentAddLabel({ photos: counts.photos, videos: counts.videos, others: 0 }, m);
  const dragEnabled = shouldBeginPhotoDragSelection({
    limit: props.limit,
    isBusy: props.isBusy,
    photoCount: props.photos.length,
  });
  const leadingCount = Math.max(0, tiles.length - props.photos.length);
  const bottomAutoScrollInset = showFoot ? footBottom + FOOT_HEIGHT + 16 : footBottom;
  const dragCallbacksRef = useRef({
    onBeginDragSelect: props.onBeginDragSelect,
    onUpdateDragSelect: props.onUpdateDragSelect,
    onEndDragSelect: props.onEndDragSelect,
  });
  useLayoutEffect(() => {
    dragCallbacksRef.current = {
      onBeginDragSelect: props.onBeginDragSelect,
      onUpdateDragSelect: props.onUpdateDragSelect,
      onEndDragSelect: props.onEndDragSelect,
    };
  });
  const dragRef = useCallback((view: PhotoGridDragView | null) => {
    if (view === null) return;
    view.setOnDragSelect((phase, anchorIndex, currentIndex) => {
      if (phase === "began") {
        dragCallbacksRef.current.onBeginDragSelect(
          Math.round(anchorIndex),
          Math.round(currentIndex),
        );
      } else if (phase === "changed") {
        dragCallbacksRef.current.onUpdateDragSelect(Math.round(currentIndex));
      } else {
        dragCallbacksRef.current.onEndDragSelect();
      }
    });
    return () => {
      view.setOnDragSelect(undefined);
    };
  }, []);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      {/* Plain header under grabber: Close left, Attach centered, Library right. */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingTop: 14,
          paddingBottom: 8,
          paddingLeft: Math.max(0, props.insets.left) + 10,
          paddingRight: Math.max(0, props.insets.right) + 10,
        }}
      >
        <View layout={{ minWidth: 72, alignItems: "flex-start" }}>
          <Pressable
            onPress={props.onClose}
            accessibilityTitle={m(msg("Close"))}
            layout={{
              width: HEADER_CONTROL,
              height: HEADER_CONTROL,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="xmark" size={18} color={theme.foreground} />
          </Pressable>
        </View>
        <View layout={{ flex: 1, alignItems: "center" }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} iosRenderer="label">
            {m(msg({ context: "verb, sheet title for attaching photos and files" })`Attach`)}
          </Text>
        </View>
        <View layout={{ minWidth: 72, alignItems: "flex-end" }}>
          {props.photoActions.includes("library") ? (
            <Pressable
              onPress={props.onLibrary}
              disabled={props.isBusy}
              accessibilityTitle={m(
                msg({ context: "noun, button opening the full system photo library" })`Library`,
              )}
              layout={{
                minHeight: HEADER_CONTROL,
                paddingLeft: 10,
                paddingRight: 10,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text fontSize={14} fontWeight="medium" color={theme.muted} iosRenderer="label">
                {m(msg({ context: "noun, button opening the full system photo library" })`Library`)}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />

      {/* Compact limited/denied strip when the privacy card isn't replacing it. */}
      {props.photoActions.includes("manage") && !showLimitedCard ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingLeft: Math.max(0, props.insets.left) + 16,
            paddingRight: Math.max(0, props.insets.right) + 16,
            paddingTop: 10,
            paddingBottom: 10,
            gap: 12,
          }}
        >
          <Text fontSize={13} color={theme.muted} layout={{ flex: 1 }}>
            {attachmentLimitedNote(m, { allowVideos: props.supportsFiles })}
          </Text>
          <Pressable
            onPress={() => uikit().presentLimitedLibraryPicker()}
            accessibilityTitle={m(msg("Manage"))}
          >
            <Text fontSize={13} fontWeight="semibold" color={theme.foreground} iosRenderer="label">
              {m(msg("Manage"))}
            </Text>
          </Pressable>
        </View>
      ) : props.photoActions.includes("settings") ||
        (props.photoAccess?.kind === "none" && props.photoAccess.reason === "restricted") ? (
        <View
          layout={{
            paddingLeft: Math.max(0, props.insets.left) + 16,
            paddingRight: Math.max(0, props.insets.right) + 16,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Text fontSize={13} color={theme.muted}>
            {attachmentDeniedNote(
              {
                canScan: props.canScan,
                allowFiles: props.supportsFiles,
                allowVideos: props.supportsFiles,
              },
              m,
            )}
          </Text>
        </View>
      ) : null}

      <NativePhotoGridDrag
        ref={dragRef}
        dragEnabled={dragEnabled}
        columns={columns}
        tileSize={side}
        gap={GAP}
        leadingCount={leadingCount}
        photoCount={props.photos.length}
        contentInsetLeft={Math.max(0, props.insets.left)}
        contentInsetTop={GAP}
        bottomAutoScrollInset={bottomAutoScrollInset}
        layout={{ flex: 1 }}
      >
        <List
          dataSource={dataSource}
          renderers={GRID_RENDERERS}
          estimatedItemSize={Math.max(110, Math.round(side))}
          contentPadding={{
            left: Math.max(0, props.insets.left),
            right: Math.max(0, props.insets.right),
            top: GAP,
            bottom: bottomAutoScrollInset,
          }}
          layout={{ flex: 1 }}
        />
      </NativePhotoGridDrag>

      {showFoot ? (
        <View
          layout={{
            position: "absolute",
            left: Math.max(0, props.insets.left) + 16,
            right: Math.max(0, props.insets.right) + 16,
            bottom: footBottom,
            alignItems: "center",
            gap: 8,
          }}
        >
          {props.notice ? (
            <View
              layout={{
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 10,
                paddingBottom: 10,
                borderWidth: 1,
              }}
              style={{ background: theme.card, borderColor: theme.borderSubtle, cornerRadius: 16 }}
            >
              <Text fontSize={13} color={theme.foreground}>
                {props.notice}
              </Text>
            </View>
          ) : null}
          {props.selection.length > 0 || props.isBusy ? (
            <Pressable
              onPress={props.onAttachSelected}
              disabled={props.isBusy}
              accessibilityTitle={actionLabel}
              layout={{
                minHeight: FOOT_HEIGHT,
                paddingLeft: 24,
                paddingRight: 24,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
              }}
              style={{ background: theme.primary, cornerRadius: FOOT_HEIGHT / 2 }}
            >
              {props.isBusy ? (
                <ActivityIndicator />
              ) : (
                <Icon name="checkmark" size={16} color={theme.primaryForeground} />
              )}
              <Text
                fontSize={14}
                fontWeight="semibold"
                color={theme.primaryForeground}
                iosRenderer="label"
              >
                {actionLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function SheetBody(props: { readonly target: SheetTarget }) {
  const { target } = props;
  const m = useMessages();
  const sideInsets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const sheetWidth = useSheetWidth();
  const insets = { left: sideInsets.left, right: sideInsets.right, bottom: bottomInset };
  const safeWidth = Math.max(0, sheetWidth - Math.max(0, insets.left) - Math.max(0, insets.right));

  const existingUsed = readDraftAttachments(target.draftKey).length + target.readExistingCount();
  const limit = selectionLimit({
    multiple: true,
    maxFiles: Math.max(1, PROVIDER_SEND_TURN_MAX_ATTACHMENTS - existingUsed),
  });
  const canScan = target.supportsFiles && uikit().isDocumentScannerSupported();
  const canAddSecret = target.onAddSecret !== undefined;

  const [photosAccess, setPhotosAccess] = useState<PhotosAccess>(() =>
    normalizePhotosAccess(uikit().attachmentPhotoAccess()),
  );
  const [cameraAccess, setCameraAccess] = useState<CameraAccess>(() =>
    normalizeCameraAccess(uikit().cameraPermission()),
  );
  const [cameraState, setCameraState] = useState<CameraState>(CAMERA_OFF);
  const [mode, setMode] = useState<SheetMode>(initialSheetMode);
  const [recents, setRecents] = useState<readonly FeedPhoto[]>([]);
  const [photosLoaded, setPhotosLoaded] = useState(false);
  const [recentsLimit, setRecentsLimit] = useState(PAGE_SIZE);
  const [captured, setCaptured] = useState<readonly CapturedItem[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const photoAccess: PhotoAccess | null = photoAccessOf(photosAccess);
  const photoActions = photoAccessActions(photoAccess);
  const recentsVisible = Platform.OS === "ios" && showsRecents(photoAccess);

  const photos = useMemo<readonly FeedPhoto[]>(() => {
    const head: FeedPhoto[] = captured.map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt,
      isScreenshot: false,
      uri: entry.attachment.thumbnailPath || entry.attachment.path,
    }));
    return head.length === 0 ? recents : [...head, ...recents];
  }, [captured, recents]);

  const availableIds = useMemo(() => new Set(photos.map((photo) => photo.id)), [photos]);
  const selection = useMemo(
    () => keepAvailable(mode.selected, availableIds),
    [mode.selected, availableIds],
  );
  const photosRef = useRef<readonly FeedPhoto[]>(photos);
  const selectionRef = useRef<readonly string[]>(selection);
  const capturedRef = useRef<readonly CapturedItem[]>(captured);
  const deliveredCapturedIdsRef = useRef<Set<string>>(new Set());
  const dragSessionRef = useRef<DragSelectionSession | null>(null);
  const suppressTapUntilRef = useRef(0);
  useLayoutEffect(() => {
    photosRef.current = photos;
    selectionRef.current = selection;
    capturedRef.current = captured;
  }, [photos, selection, captured]);

  // Ask for permissions once on open (photos first on iOS, then camera).
  useEffect(() => {
    mountedRef.current = true;
    void (async () => {
      if (
        Platform.OS === "ios" &&
        normalizePhotosAccess(uikit().attachmentPhotoAccess()) === "undetermined"
      ) {
        const nextPhotos = normalizePhotosAccess(await uikit().requestPhotoLibraryAccess());
        if (mountedRef.current) setPhotosAccess(nextPhotos);
      }
      if (!mountedRef.current) return;
      if (normalizeCameraAccess(uikit().cameraPermission()) === "undetermined") {
        const granted = await uikit().requestCameraPermission();
        if (mountedRef.current) setCameraAccess(granted ? "granted" : "denied");
      }
    })();
    return () => {
      mountedRef.current = false;
      const undelivered = capturedRef.current
        .filter((entry) => !deliveredCapturedIdsRef.current.has(entry.id))
        .map((entry) => entry.attachment);
      if (undelivered.length > 0) {
        discardAttachmentFiles(undelivered);
      }
    };
  }, []);

  // Load recent photos and videos and observe PhotoKit changes when permitted on iOS.
  useEffect(() => {
    if (!recentsVisible) return;
    let cancelled = false;
    const load = () => {
      void uikit()
        .recentPhotos(recentsLimit, target.supportsFiles)
        .then((rows) => {
          if (cancelled) return;
          setRecents(
            rows.map((row) => ({
              id: row.id,
              createdAt: row.createdAt > 0 ? row.createdAt : null,
              isScreenshot: row.isScreenshot,
              mediaType: row.mediaType === "video" ? "video" : "photo",
              duration: row.mediaType === "video" ? row.duration : null,
            })),
          );
          setPhotosLoaded(true);
        })
        .catch(() => {
          if (!cancelled) setPhotosLoaded(true);
        });
    };
    load();
    uikit().setOnPhotoLibraryChange(() => load());
    return () => {
      cancelled = true;
      uikit().setOnPhotoLibraryChange(undefined);
    };
  }, [recentsVisible, recentsLimit, target.supportsFiles]);

  // Run the shared live camera while the grid or full camera is active.
  const cameraShouldRun = cameraAccess === "granted" && isCameraLive(mode);
  const activeCameraState = cameraShouldRun ? cameraState : CAMERA_OFF;
  const cameraPosition: CameraPosition =
    mode.kind === "fullCamera" ? mode.facing : activeCameraState.position;
  useEffect(() => {
    if (!cameraShouldRun) {
      uikit().stopAttachmentCamera();
      return;
    }
    uikit().startAttachmentCamera(cameraPosition, (next) => {
      if (!mountedRef.current) return;
      setCameraState({
        status:
          next.status === "starting" ||
          next.status === "running" ||
          next.status === "paused" ||
          next.status === "failed"
            ? next.status
            : "off",
        position: next.position === "front" ? "front" : "back",
        canFlip: next.canFlip,
        reason: next.reason || null,
      });
    });
    return () => {
      uikit().stopAttachmentCamera();
    };
  }, [cameraShouldRun, cameraPosition]);

  const closeSheet = () => {
    uikit().dismissSheet();
  };

  const deliverAndClose = (
    result: AttachmentPickResult,
    title?: string,
    afterDismiss?: () => void,
  ) => {
    if (result.attachments.length > 0 || result.failedNames.length > 0) {
      appendAttachmentPickResult({
        key: target.draftKey,
        environmentId: target.environmentId,
        result,
        readExistingCount: target.readExistingCount,
        title,
      });
    }
    closeSheet();
    if (afterDismiss) {
      setTimeout(afterDismiss, 260);
    }
  };

  const resolveSelectionForDelivery = async (
    selectedIds: readonly string[],
  ): Promise<AttachmentPickResult> => {
    if (selectedIds.length === 0) {
      return { attachments: [], failedNames: [] };
    }
    const capturedById = new Map(capturedRef.current.map((entry) => [entry.id, entry.attachment]));
    const options = buildAttachmentPickerOptions(target.environmentId, limit);
    const ordered: PickedAttachment[] = [];
    const failedNames: string[] = [];
    const exportedFiles: PickedAttachment[] = [];
    const deliveredCaptures: string[] = [];

    for (const id of selectedIds) {
      if (!mountedRef.current) {
        if (exportedFiles.length > 0) discardAttachmentFiles(exportedFiles);
        return { attachments: [], failedNames: [] };
      }
      const capturedAtt = capturedById.get(id);
      if (capturedAtt) {
        deliveredCaptures.push(id);
        ordered.push(capturedAtt);
        continue;
      }
      const single = await uikit().exportPhotoAssets([id], options);
      if (!mountedRef.current) {
        if (single.attachments.length > 0) discardAttachmentFiles(single.attachments);
        if (exportedFiles.length > 0) discardAttachmentFiles(exportedFiles);
        return { attachments: [], failedNames: [] };
      }
      for (const att of single.attachments) {
        exportedFiles.push(att);
        ordered.push(att);
      }
      failedNames.push(...single.failedNames);
    }

    for (const id of deliveredCaptures) {
      deliveredCapturedIdsRef.current.add(id);
    }
    return { attachments: ordered, failedNames };
  };

  const runExternal = (
    source: ExternalSource,
    task: () => Promise<AttachmentPickResult | null>,
    failureText: string,
    title?: string,
  ) => {
    if (isBusy) return;
    dragSessionRef.current = null;
    suppressTapUntilRef.current = 0;
    const currentSelection = selectionRef.current;
    setIsBusy(true);
    setNotice(null);
    setMode((prev) => beginExternal(withSelected(prev, currentSelection), source));
    void (async () => {
      const result = await task();
      if (!mountedRef.current) {
        if (result && result.attachments.length > 0) {
          discardAttachmentFiles(result.attachments);
        }
        return;
      }
      if (result && (result.attachments.length > 0 || result.failedNames.length > 0)) {
        let selected: AttachmentPickResult;
        try {
          selected = await resolveSelectionForDelivery(currentSelection);
        } catch (error) {
          if (result.attachments.length > 0) discardAttachmentFiles(result.attachments);
          throw error;
        }
        if (!mountedRef.current) {
          if (result.attachments.length > 0) discardAttachmentFiles(result.attachments);
          return;
        }
        deliverAndClose(
          {
            attachments: [...selected.attachments, ...result.attachments],
            failedNames: [...selected.failedNames, ...result.failedNames],
          },
          title,
        );
      } else {
        setMode(endExternal);
      }
    })()
      .catch(() => {
        if (!mountedRef.current) return;
        setNotice(failureText);
        setMode(endExternal);
      })
      .finally(() => {
        if (mountedRef.current) setIsBusy(false);
      });
  };

  const attachSelected = (afterDismiss?: () => void) => {
    if (isBusy) return;
    dragSessionRef.current = null;
    suppressTapUntilRef.current = 0;
    const currentSelection = selectionRef.current;
    setIsBusy(true);
    setNotice(null);
    void resolveSelectionForDelivery(currentSelection)
      .then((resolved) => {
        if (!mountedRef.current) return;
        deliverAndClose(resolved, undefined, afterDismiss);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setNotice(
          target.supportsFiles
            ? m(msg("Could not attach media."))
            : m(msg("Could not attach photos.")),
        );
      })
      .finally(() => {
        if (mountedRef.current) setIsBusy(false);
      });
  };

  const handleTogglePhoto = (id: string) => {
    if (isBusy || Date.now() < suppressTapUntilRef.current) return;
    const next = toggleSelection(selection, id, limit);
    selectionRef.current = next;
    setNotice(
      next === selection
        ? attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles })
        : null,
    );
    setMode((prev) => withSelected(prev, next));
  };

  const handleBeginDragSelect = (anchorIndex: number, currentIndex: number) => {
    if (isBusy || limit <= 1) return;
    const update = beginDragSelection(
      photosRef.current,
      selectionRef.current,
      anchorIndex,
      limit,
      currentIndex,
    );
    if (!update) return;
    dragSessionRef.current = update.session;
    suppressTapUntilRef.current = Number.POSITIVE_INFINITY;
    selectionRef.current = update.selected;
    setNotice(
      update.hitLimit
        ? attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles })
        : null,
    );
    setMode((prev) => withSelected(prev, update.selected));
  };

  const handleUpdateDragSelect = (currentIndex: number) => {
    const active = dragSessionRef.current;
    if (!active || isBusy) return;
    const update = updateDragSelection(photosRef.current, active, currentIndex, limit);
    dragSessionRef.current = update.session;
    selectionRef.current = update.selected;
    setNotice(
      update.hitLimit
        ? attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles })
        : null,
    );
    setMode((prev) => withSelected(prev, update.selected));
  };

  const handleEndDragSelect = () => {
    if (dragSessionRef.current === null) return;
    dragSessionRef.current = null;
    suppressTapUntilRef.current = Date.now() + 180;
  };

  const handleCapture = () => {
    if (isBusy || activeCameraState.status !== "running") return;
    if (Platform.OS === "ios" && limit > 1 && selectionRef.current.length >= limit) {
      setNotice(attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles }));
      return;
    }
    uikit().impactHaptic();
    setIsBusy(true);
    setNotice(null);
    const options = buildAttachmentPickerOptions(target.environmentId, limit);
    void uikit()
      .captureAttachmentPhoto(options)
      .then((result) => {
        if (!mountedRef.current) {
          if (result.attachments.length > 0) {
            discardAttachmentFiles(result.attachments);
          }
          return;
        }
        const first = result.attachments[0];
        if (!first) {
          setNotice(m(msg("The camera didn’t take that photo. Try again.")));
          return;
        }
        if (Platform.OS !== "ios" || limit === 1) {
          deliverAndClose(result);
          return;
        }
        const now = Date.now();
        const id = `capture:${now}`;
        setCaptured((prev) => [{ id, createdAt: now, attachment: first }, ...prev]);
        setMode((prev) => {
          const exiting = prev.kind === "fullCamera" ? exitFullCamera(prev) : prev;
          const nextSel = toggleSelection(exiting.selected, id, limit);
          return withSelected(exiting, nextSel);
        });
      })
      .catch(() => {
        if (mountedRef.current) setNotice(m(msg("The camera didn’t take that photo. Try again.")));
      })
      .finally(() => {
        if (mountedRef.current) setIsBusy(false);
      });
  };

  const handleRecordVideo = () => {
    if (!target.supportsFiles || isBusy) return;
    if (selectionRef.current.length >= limit) {
      setNotice(attachmentFullNotice(limit, m, { allowVideos: true }));
      return;
    }
    if (cameraAccess === "denied") {
      t3Platform().openAppSettings();
      return;
    }
    uikit().stopAttachmentCamera();
    const options = buildAttachmentPickerOptions(
      target.environmentId,
      Math.max(1, limit - selectionRef.current.length),
    );
    runExternal(
      "camera",
      () => uikit().takePhoto(options),
      m(msg("Could not record video. Try again.")),
    );
  };

  const handleScan = () => {
    if (selectionRef.current.length >= limit) {
      setNotice(attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles }));
      return;
    }
    const options = buildAttachmentPickerOptions(
      target.environmentId,
      Math.max(1, limit - selectionRef.current.length),
    );
    runExternal(
      "scanner",
      () => uikit().scanDocument(options),
      m(msg("The document couldn’t be scanned. Try again.")),
      m(msg("Could not attach file")),
    );
  };

  const handleFiles = () => {
    if (selectionRef.current.length >= limit) {
      setNotice(attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles }));
      return;
    }
    const options = buildAttachmentPickerOptions(
      target.environmentId,
      Math.max(1, limit - selectionRef.current.length),
    );
    runExternal(
      "files",
      () => uikit().pickDocuments(options),
      m(msg("Could not open the file picker.")),
      m(msg("Could not attach file")),
    );
  };

  const handleLibrary = () => {
    if (selectionRef.current.length >= limit) {
      setNotice(attachmentFullNotice(limit, m, { allowVideos: target.supportsFiles }));
      return;
    }
    const options = buildAttachmentPickerOptions(
      target.environmentId,
      Math.max(1, limit - selectionRef.current.length),
    );
    runExternal(
      "library",
      () => uikit().pickMedia(options),
      m(msg("Could not open the photo library.")),
    );
  };

  const handleSecret = () => {
    if (!target.onAddSecret) return;
    if (selectionRef.current.length > 0) {
      attachSelected(target.onAddSecret);
      return;
    }
    closeSheet();
    setTimeout(() => target.onAddSecret?.(), 260);
  };

  const handleExpandCamera = () => {
    uikit().expandActiveSheet();
    setMode((prev) => enterFullCamera(prev, activeCameraState.position));
  };

  if (mode.kind === "fullCamera") {
    return (
      <FullCameraView
        insets={insets}
        isBusy={isBusy}
        supportsFiles={target.supportsFiles}
        cameraAccess={cameraAccess}
        cameraState={activeCameraState}
        notice={notice}
        onBack={() => setMode(exitFullCamera)}
        onLibrary={handleLibrary}
        onCapture={handleCapture}
        onFlip={() => setMode(flipFacing)}
        onRecordVideo={handleRecordVideo}
      />
    );
  }

  if (Platform.OS !== "ios") {
    return (
      <SourceSheetView
        insets={insets}
        safeWidth={safeWidth}
        canScan={canScan}
        supportsFiles={target.supportsFiles}
        canAddSecret={canAddSecret}
        cameraAccess={cameraAccess}
        cameraState={activeCameraState}
        isBusy={isBusy}
        notice={notice}
        onClose={closeSheet}
        onExpandCamera={handleExpandCamera}
        onCapture={handleCapture}
        onScan={handleScan}
        onFiles={handleFiles}
        onLibrary={handleLibrary}
        onSecret={handleSecret}
      />
    );
  }

  return (
    <PhotoGridSheetView
      insets={insets}
      safeWidth={safeWidth}
      photos={photos}
      photosLoaded={photosLoaded}
      hasMoreRecents={recents.length >= recentsLimit}
      recentsLimit={recentsLimit}
      photoAccess={photoAccess}
      photoActions={photoActions}
      cameraAccess={cameraAccess}
      cameraRunning={activeCameraState.status === "running"}
      canScan={canScan}
      supportsFiles={target.supportsFiles}
      canAddSecret={canAddSecret}
      isBusy={isBusy}
      limit={limit}
      selection={selection}
      notice={notice}
      onClose={closeSheet}
      onLibrary={handleLibrary}
      onExpandCamera={handleExpandCamera}
      onCapture={handleCapture}
      onScan={handleScan}
      onFiles={handleFiles}
      onSecret={handleSecret}
      onTogglePhoto={handleTogglePhoto}
      onBeginDragSelect={handleBeginDragSelect}
      onUpdateDragSelect={handleUpdateDragSelect}
      onEndDragSelect={handleEndDragSelect}
      onLoadMore={() => setRecentsLimit((prev) => prev + PAGE_SIZE)}
      onAttachSelected={() => attachSelected()}
    />
  );
}
