import { wholeUploadPercent } from "@t3tools/client-runtime/upload-progress";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { msg } from "gt-i18n";
import { Image, ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { useAssetUrlState } from "../../state/assets.ts";
import {
  type DraftAttachment,
  retryAttachmentUpload,
  useAttachmentUploadStatus,
} from "../../state/composerAttachments.ts";
import { useAssetImageLoader } from "../../ui/assetImages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { formatVoiceElapsed } from "../voice/voiceInputPresentation.ts";

// apps/mobile's ComposerAttachmentStrip: 72 pt tiles, 16 pt corners, a 22 pt remove button.
const TILE = 72;
const RADIUS = 16;
const REMOVE = 22;
const OVERLAY = "rgba(0, 0, 0, 0.55)";
const BADGE = "rgba(0, 0, 0, 0.7)";
const ON_OVERLAY = "#ffffff";

const MEDIA_MENU = [
  { id: "camera", title: msg("Take Photo"), group: "", on: false, systemImage: "camera" },
  { id: "media", title: msg("Photo Library"), group: "", on: false, systemImage: "photo" },
] as const;
const FILES_MENU_ITEM = {
  id: "files",
  title: msg("Choose Files"),
  group: "",
  on: false,
  systemImage: "folder",
} as const;
const SECRET_MENU_ITEM = {
  id: "secret",
  title: msg("Add Secret"),
  group: "",
  on: false,
  systemImage: "lock",
} as const;

/** apps/mobile's ComposerAttachmentButton: Camera / Photo Library / Choose Files / Add Secret. */
export function AttachButton(props: {
  readonly size: number;
  readonly enabled: boolean;
  /** Without server config only photos can be offered. */
  readonly supportsFiles: boolean;
  readonly onPick: (source: "media" | "camera" | "files") => void;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const items = [
    ...MEDIA_MENU,
    ...(props.supportsFiles ? [FILES_MENU_ITEM] : []),
    ...(props.onAddSecret ? [SECRET_MENU_ITEM] : []),
  ];
  return (
    <View
      layout={{
        width: props.size,
        height: props.size,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <Icon name="plus" size={20} color={props.enabled ? theme.foreground : theme.tertiary} />
      {props.enabled ? (
        <MenuOverlay
          accessibilityTitle={m(msg("Add attachment"))}
          items={items.map((item) => ({
            ...item,
            title: m(
              item.id === "camera" && props.supportsFiles ? msg("Take Photo or Video") : item.title,
            ),
          }))}
          onSelect={(id) => {
            const item = items.find((candidate) => candidate.id === id);
            if (item?.id === "secret") props.onAddSecret?.();
            else if (item !== undefined) props.onPick(item.id);
          }}
        />
      ) : null}
    </View>
  );
}

// One loader per cached file, so a tile that re-renders keeps its decoded image.
const localLoaders = new Map<string, ImageLoader>();
function localImageLoader(path: string): ImageLoader {
  const cached = localLoaders.get(path);
  if (cached !== undefined) return cached;
  if (localLoaders.size >= 200) localLoaders.delete(localLoaders.keys().next().value!);
  const loader = new ImageLoader(() => t3Platform().readCacheFileBytes(path), {
    allowCaching: true,
  });
  localLoaders.set(path, loader);
  return loader;
}

function RemoveButton(props: { readonly name: string; readonly onPress: () => void }) {
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityTitle={m(msg`Remove ${{ name: props.name }}`)}
      layout={{
        position: "absolute",
        top: 0,
        right: 0,
        width: REMOVE + 8,
        height: REMOVE + 8,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <View
        layout={{ width: REMOVE, height: REMOVE, justifyContent: "center", alignItems: "center" }}
        style={{ background: OVERLAY, cornerRadius: REMOVE / 2 }}
      >
        <Icon name="xmark" size={9} color={ON_OVERLAY} />
      </View>
    </Pressable>
  );
}

const VOICE_BLUE = "#087AFF";
const VOICE_HEIGHT = 48;

export function VoiceMessage(props: { readonly duration: number }) {
  return (
    <View
      layout={{
        flexDirection: "row",
        alignSelf: "flex-start",
        alignItems: "center",
        gap: 8,
        height: VOICE_HEIGHT,
        paddingLeft: 8,
        paddingRight: 16,
      }}
      style={{ background: VOICE_BLUE, cornerRadius: VOICE_HEIGHT / 2 }}
    >
      <View
        layout={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
        style={{ background: ON_OVERLAY, cornerRadius: 16 }}
      >
        <Icon name="play.fill" size={16} color={VOICE_BLUE} />
      </View>
      <View layout={{ flexDirection: "row" }}>
        <Icon name="waveform" size={22} color={ON_OVERLAY} />
        <Icon name="waveform" size={22} color={ON_OVERLAY} />
        <Icon name="waveform" size={22} color={ON_OVERLAY} />
      </View>
      <Text fontSize={14} fontWeight="medium" color={ON_OVERLAY} iosRenderer="label">
        {formatVoiceElapsed(props.duration)}
      </Text>
    </View>
  );
}

function FileTile(props: { readonly name: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{
        width: TILE,
        height: TILE,
        justifyContent: "center",
        alignItems: "center",
        gap: 4,
        paddingLeft: 8,
        paddingRight: 8,
      }}
      style={{ background: theme.subtle, cornerRadius: RADIUS }}
    >
      <Icon name="doc" size={22} color={theme.secondary} />
      <Text
        fontSize={11}
        color={theme.foreground}
        numberOfLines={1}
        iosRenderer="label"
        layout={{ alignSelf: "stretch" }}
      >
        {props.name}
      </Text>
    </View>
  );
}

/** Upload progress, or Retry after a failure, at the tile's lower left. */
function UploadBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment;
}) {
  const theme = useTheme();
  const m = useMessages();
  const status = useAttachmentUploadStatus(props.environmentId, props.attachment.id);
  if (status === undefined || status.status === "ready") return null;
  const failed = status.status === "failed";
  const voice = voiceMessageDuration(props.attachment) !== null;
  return (
    <>
      {failed ? (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderWidth: 2 }}
          style={{ borderColor: theme.danger, cornerRadius: RADIUS }}
        />
      ) : null}
      <Pressable
        onPress={() => {
          if (failed) retryAttachmentUpload(props.environmentId, props.attachment.id);
        }}
        layout={{
          position: "absolute",
          left: voice ? 54 : 2,
          bottom: voice ? 14 : 2,
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          paddingLeft: 4,
          paddingRight: 4,
          paddingTop: 2,
          paddingBottom: 2,
        }}
        style={{ background: BADGE, cornerRadius: 9 }}
      >
        <Icon name={failed ? "arrow.clockwise" : "arrow.up"} size={10} color={ON_OVERLAY} />
        <Text fontSize={10} color={ON_OVERLAY}>
          {failed ? m(msg("Retry")) : `${wholeUploadPercent(status.progress)}%`}
        </Text>
      </Pressable>
    </>
  );
}

function DraftTile(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment;
}) {
  const theme = useTheme();
  const { attachment } = props;
  const preview = attachment.thumbnailPath || (attachment.kind === "image" ? attachment.path : "");
  const duration = voiceMessageDuration(attachment);
  if (duration !== null) return <VoiceMessage duration={duration} />;
  if (preview === "") return <FileTile name={attachment.name} />;
  return (
    <View
      layout={{ width: TILE, height: TILE }}
      style={{ background: theme.subtle, cornerRadius: RADIUS }}
    >
      <Image
        image={localImageLoader(preview)}
        resizeMode="cover"
        layout={{ width: TILE, height: TILE, overflow: "hidden" }}
        style={{ cornerRadius: RADIUS }}
      />
      {attachment.kind === "video" ? (
        <View
          isUserInteractionEnabled={false}
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <View
            layout={{ width: 28, height: 28, justifyContent: "center", alignItems: "center" }}
            style={{ background: OVERLAY, cornerRadius: 14 }}
          >
            <Icon name="play.fill" size={12} color={ON_OVERLAY} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** A queued message's attachment kept by an edit, like apps/mobile's ComposerQueuedEditAttachments. */
function QueuedTile(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
}) {
  const theme = useTheme();
  const { attachment } = props;
  const isImage = attachment.type === "image" || attachment.mimeType.startsWith("image/");
  const resource = {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
  const state = useAssetUrlState(props.environmentId, resource);
  // By the file's own key, so a URL minted again after a reconnect downloads nothing.
  const loader = useAssetImageLoader(props.environmentId, resource, isImage ? state : null);
  const duration = voiceMessageDuration(attachment);
  if (duration !== null) return <VoiceMessage duration={duration} />;
  if (!isImage) return <FileTile name={attachment.name} />;
  return loader === null ? (
    <View
      layout={{ width: TILE, height: TILE }}
      style={{ background: theme.subtle, cornerRadius: RADIUS }}
    />
  ) : (
    <Image
      image={loader}
      resizeMode="cover"
      layout={{ width: TILE, height: TILE, overflow: "hidden" }}
      style={{ background: theme.subtle, cornerRadius: RADIUS }}
    />
  );
}

function tileLayout(attachment: ChatAttachment | DraftAttachment) {
  return voiceMessageDuration(attachment) === null
    ? { width: TILE, height: TILE }
    : { paddingRight: REMOVE + 8, height: VOICE_HEIGHT };
}

function PendingTile(props: { readonly size: number; readonly radius: number }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      disabled
      onPress={() => undefined}
      accessibilityTitle={m(msg("Preparing attachment"))}
      layout={{
        width: props.size,
        height: props.size,
        justifyContent: "center",
        alignItems: "center",
      }}
      style={{ background: theme.subtle, cornerRadius: props.radius }}
    >
      <ActivityIndicator />
    </Pressable>
  );
}

/** apps/mobile's ComposerAttachmentStrip: a horizontal row of removable tiles above the draft. */
export function AttachmentStrip(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  readonly queued: ReadonlyArray<ChatAttachment>;
  readonly pending: boolean;
  readonly enabled: boolean;
  readonly onRemove: (id: string) => void;
  readonly onRemoveQueued: (id: string) => void;
  /** A tapped tile previews its attachment, like apps/mobile's draft strip. */
  readonly onPreview: (id: string) => void;
  readonly onPreviewQueued: (attachment: ChatAttachment) => void;
}) {
  if (props.attachments.length === 0 && props.queued.length === 0 && !props.pending) return null;
  const height =
    !props.pending &&
    [...props.queued, ...props.attachments].every(
      (attachment) => voiceMessageDuration(attachment) !== null,
    )
      ? VOICE_HEIGHT
      : TILE;
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: props.attachments.length + props.queued.length > 0 ? 10 : 0,
        height,
      }}
    >
      <ScrollView
        showsHorizontalScrollIndicator={false}
        layout={{ flex: undefined, flexShrink: 1, flexDirection: "row", height }}
      >
        <ScrollViewContent layout={{ flexDirection: "row", gap: 10 }}>
          {props.queued.map((attachment) => (
            <View key={attachment.id} layout={tileLayout(attachment)}>
              <Pressable onPress={() => props.onPreviewQueued(attachment)}>
                <QueuedTile environmentId={props.environmentId} attachment={attachment} />
              </Pressable>
              {props.enabled ? (
                <RemoveButton
                  name={attachment.name}
                  onPress={() => props.onRemoveQueued(attachment.id)}
                />
              ) : null}
            </View>
          ))}
          {props.attachments.map((attachment) => (
            <View key={attachment.id} layout={tileLayout(attachment)}>
              <Pressable onPress={() => props.onPreview(attachment.id)}>
                <DraftTile environmentId={props.environmentId} attachment={attachment} />
              </Pressable>
              <UploadBadge environmentId={props.environmentId} attachment={attachment} />
              {props.enabled ? (
                <RemoveButton
                  name={attachment.name}
                  onPress={() => props.onRemove(attachment.id)}
                />
              ) : null}
            </View>
          ))}
        </ScrollViewContent>
      </ScrollView>
      {/* Outside the scroller, so a full row cannot push it out of view. */}
      {props.pending ? <PendingTile size={TILE} radius={RADIUS} /> : null}
    </View>
  );
}

const COMPACT_TILE = 30;

/** A failed upload on a compact tile: tap it to retry. */
function CompactUploadBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: DraftAttachment;
}) {
  const theme = useTheme();
  const m = useMessages();
  const status = useAttachmentUploadStatus(props.environmentId, props.attachment.id);
  if (status?.status !== "failed") return null;
  return (
    <Pressable
      onPress={() => retryAttachmentUpload(props.environmentId, props.attachment.id)}
      accessibilityTitle={m(msg`Retry uploading ${{ name: props.attachment.name }}`)}
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        width: COMPACT_TILE,
        height: COMPACT_TILE,
        justifyContent: "center",
        alignItems: "center",
        borderWidth: 2,
      }}
      style={{ background: OVERLAY, borderColor: theme.danger, cornerRadius: 8 }}
    >
      <Icon name="arrow.clockwise" size={12} color={ON_OVERLAY} />
    </Pressable>
  );
}

/**
 * apps/mobile's compact attachments: while the draft is one line, its first attachments ride the
 * bar as small thumbnails, with a count for the rest.
 */
export function CompactAttachments(props: {
  readonly environmentId: EnvironmentId;
  readonly attachments: ReadonlyArray<DraftAttachment>;
  readonly pending: boolean;
  readonly onRemove?: (id: string) => void;
  readonly limit: number;
  readonly onPreview: (id: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const limit = Math.max(1, props.limit - (props.pending ? 1 : 0));
  const rest = props.attachments.length - limit;
  return (
    <View
      layout={{ height: 44, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: 4 }}
    >
      {props.attachments.slice(0, limit).map((attachment) => {
        const preview =
          attachment.thumbnailPath || (attachment.kind === "image" ? attachment.path : "");
        return (
          <View key={attachment.id} layout={{ width: COMPACT_TILE, height: COMPACT_TILE }}>
            <Pressable
              onPress={() => props.onPreview(attachment.id)}
              accessibilityTitle={m(msg`Open ${{ name: attachment.name }}`)}
              layout={{
                width: COMPACT_TILE,
                height: COMPACT_TILE,
                justifyContent: "center",
                alignItems: "center",
                overflow: "hidden",
              }}
              style={{ background: theme.subtle, cornerRadius: 8 }}
            >
              {preview === "" ? (
                <Icon name="doc" size={15} color={theme.secondary} />
              ) : (
                <Image
                  image={localImageLoader(preview)}
                  resizeMode="cover"
                  layout={{ width: COMPACT_TILE, height: COMPACT_TILE }}
                />
              )}
            </Pressable>
            <CompactUploadBadge environmentId={props.environmentId} attachment={attachment} />
            {props.onRemove === undefined ? null : (
              <Pressable
                onPress={() => props.onRemove?.(attachment.id)}
                accessibilityTitle={m(msg`Remove ${{ name: attachment.name }}`)}
                layout={{
                  position: "absolute",
                  top: -7,
                  right: -7,
                  width: 22,
                  height: 22,
                  justifyContent: "center",
                  alignItems: "center",
                }}
              >
                <View
                  layout={{ width: 14, height: 14, justifyContent: "center", alignItems: "center" }}
                  style={{ background: OVERLAY, cornerRadius: 7 }}
                >
                  <Icon name="xmark" size={8} color={ON_OVERLAY} />
                </View>
              </Pressable>
            )}
          </View>
        );
      })}
      {rest > 0 ? (
        <View
          layout={{
            width: COMPACT_TILE,
            height: COMPACT_TILE,
            justifyContent: "center",
            alignItems: "center",
          }}
          style={{ background: theme.subtle, cornerRadius: 8 }}
        >
          <Text fontSize={11} fontWeight="bold" color={theme.muted}>
            {`+${rest}`}
          </Text>
        </View>
      ) : null}
      {props.pending ? <PendingTile size={COMPACT_TILE} radius={8} /> : null}
    </View>
  );
}
