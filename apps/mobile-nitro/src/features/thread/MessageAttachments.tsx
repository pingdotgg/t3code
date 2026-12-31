import { useAtomValue } from "@effect/atom-react";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { imageMimeType } from "@t3tools/shared/image";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import type { View as NativeView } from "nitro-ui-renderer/hybrids";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useAssetUrlState, useShownImage } from "../../state/assets.ts";
import { environmentSession } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { fileIconName, Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useAssetImageLoader } from "../../ui/assetImages.ts";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { shareUrl } from "../../ui/uikit.ts";
import { MediaMenu, shareMediaUrl } from "../files/FilePreviews.tsx";
import { openAttachment } from "../files/openAttachment.ts";
import { VideoFilePreview } from "../files/VideoFilePreview.tsx";
import { VoiceMessage } from "./AttachmentStrip.tsx";
import { cachedImageDimensions, displaySize, rememberImageDimensions } from "./ViewedImages.tsx";

// apps/mobile's UserMessageMedia: a 320 pt collage, 20 pt corners and hairline gaps.
const MEDIA_WIDTH = 320;
const MEDIA_RADIUS = 20;
const COLLAGE_HEIGHT = 192;
const HAIRLINE = 1 / 3;
export const FILE_CARD_WIDTH = 280;
const SHARE_FILE_MAX_BYTES = 50 * 1024 * 1024;

export function isImageAttachment(attachment: ChatAttachment): boolean {
  return attachment.type === "image" || imageMimeType(attachment) !== null;
}

export function isVideoAttachment(attachment: ChatAttachment): boolean {
  return attachment.type === "file" && videoMimeType(attachment) !== null;
}

export function isMediaAttachment(attachment: ChatAttachment): boolean {
  return isImageAttachment(attachment) || isVideoAttachment(attachment);
}

function attachmentResource(attachment: ChatAttachment) {
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: attachment.mimeType,
    disposition: "inline",
  } as const;
}

/** The thumbnails a message draws, by attachment id, so the viewer opens from and closes into them. */
type ThumbnailViews = Map<string, NativeView>;

function useOpenAttachment(threadRef: ScopedThreadRef) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (
    attachment: ChatAttachment,
    gallery?: ReadonlyArray<ChatAttachment>,
    views?: ThumbnailViews,
  ) =>
    openAttachment(navigation, threadRef, attachment, gallery, (candidate) =>
      views?.get(candidate.id),
    );
}

/**
 * A message's image. `fitWidth` draws it at its own shape up to that width, as apps/mobile does for
 * a lone image; otherwise it fills `size` (collage cells).
 */
export function AttachmentImage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly attachment: ChatAttachment;
  readonly gallery: ReadonlyArray<ChatAttachment>;
  readonly views: ThumbnailViews;
  readonly fitWidth?: number;
  readonly size?: { readonly width: number | undefined; readonly height: number };
  readonly cornerRadius: number;
  readonly background: string;
}) {
  const { attachment, views } = props;
  const open = useOpenAttachment(props.threadRef);
  const { environmentId } = props.threadRef;
  const resource = attachmentResource(attachment);
  const state = useShownImage(environmentId, resource);
  // The image stays while its machine is away, but saving and opening it have to load from there.
  const isConnected = useAtomValue(
    environmentSession.preparedConnectionValueAtom(environmentId),
    Option.isSome,
  );
  const loader = useAssetImageLoader(environmentId, resource, state);
  const cacheKey = `${props.threadRef.environmentId}:attachment:${attachment.id}`;
  const serverDimensions = state._tag === "Success" ? state.imageDimensions : undefined;
  rememberImageDimensions(cacheKey, serverDimensions);
  const [measured, setMeasured] = useState<{ width: number; height: number } | undefined>();
  const dimensions = serverDimensions ?? measured ?? cachedImageDimensions(cacheKey);
  const fit = props.fitWidth;

  // Older servers send no dimensions; the decoded image gives them.
  useEffect(() => {
    if (fit === undefined || loader === null || dimensions !== undefined) return;
    let live = true;
    loader.loadImage().then(
      (loaded) => {
        const next = { width: loaded.width, height: loaded.height };
        rememberImageDimensions(cacheKey, next);
        if (live) setMeasured(next);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [cacheKey, dimensions, fit, loader]);

  const layout =
    fit === undefined
      ? { width: props.size?.width, height: props.size?.height ?? COLLAGE_HEIGHT }
      : dimensions === undefined
        ? { width: Math.min(fit, 480), height: Math.round(Math.min(fit, 480) / 1.3) }
        : displaySize(fit, dimensions);
  const style = { background: props.background, cornerRadius: props.cornerRadius };
  if (state._tag !== "Success" || loader === null) {
    return (
      <View layout={{ ...layout, alignItems: "center", justifyContent: "center" }} style={style}>
        {state._tag === "Failure" ? null : <ActivityIndicator />}
      </View>
    );
  }
  return (
    <MediaMenu
      url={isConnected ? state.url : null}
      media={{ name: attachment.name, mimeType: attachment.mimeType }}
    >
      <Pressable onPress={() => open(attachment, props.gallery, views)}>
        <Image
          ref={(view: NativeView | null) => {
            if (view === null) return;
            views.set(attachment.id, view);
            return () => {
              if (views.get(attachment.id) === view) views.delete(attachment.id);
            };
          }}
          image={loader}
          resizeMode="cover"
          layout={{ ...layout, overflow: "hidden" }}
          style={style}
        />
      </Pressable>
    </MediaMenu>
  );
}

function AttachmentVideo(props: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatAttachment;
  readonly width: number;
  readonly lone: boolean;
}) {
  const state = useAssetUrlState(props.environmentId, attachmentResource(props.attachment));
  return (
    <View layout={{ width: props.width }}>
      <VideoFilePreview
        url={state._tag === "Success" ? state.url : null}
        inline
        media={{ name: props.attachment.name, mimeType: props.attachment.mimeType }}
        cornerRadius={MEDIA_RADIUS}
        {...(props.lone ? { loneMaxWidth: props.width } : {})}
      />
    </View>
  );
}

/** A border drawn over media, so the picture's own edge never shows past the rounded corner. */
function MediaBorder(props: { readonly radius: number }) {
  const theme = useTheme();
  return (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderWidth: 1 }}
      style={{ borderColor: theme.border, cornerRadius: props.radius }}
    />
  );
}

/**
 * apps/mobile's UserMessageMedia: a sent message's images and videos above its bubble. Two or more
 * images share one collage; otherwise each stands alone, an image at its own shape.
 */
export function UserMessageMedia(props: {
  readonly threadRef: ScopedThreadRef;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly maxWidth: number;
}) {
  const theme = useTheme();
  const views = useState<ThumbnailViews>(() => new Map())[0];
  const { attachments } = props;
  const images = attachments.filter(isImageAttachment);
  const width = Math.min(MEDIA_WIDTH, props.maxWidth);
  const imageBackground = colorWithAlpha(theme.userBubbleForeground, 0x26 / 255);

  if (attachments.length > 1 && images.length === attachments.length) {
    // A cell grows only along a row; in an auto-height column `flex: 1` would collapse it.
    const cell = (attachment: ChatAttachment, height: number, inRow: boolean) => (
      <View key={attachment.id} layout={inRow ? { flex: 1, minWidth: 0 } : undefined}>
        <AttachmentImage
          threadRef={props.threadRef}
          attachment={attachment}
          gallery={images}
          views={views}
          size={{ width: undefined, height }}
          cornerRadius={0}
          background={imageBackground}
        />
      </View>
    );
    const rows: ChatAttachment[][] = [];
    for (let index = 0; index < images.length; index += 2) {
      rows.push(images.slice(index, index + 2));
    }
    return (
      <View
        layout={{ width, overflow: "hidden", gap: HAIRLINE }}
        style={{ background: theme.border, cornerRadius: MEDIA_RADIUS }}
      >
        {images.length === 3 ? (
          <View layout={{ flexDirection: "row", gap: HAIRLINE }}>
            <View layout={{ flex: 3, minWidth: 0 }}>{cell(images[0]!, COLLAGE_HEIGHT, false)}</View>
            <View layout={{ flex: 2, minWidth: 0, gap: HAIRLINE }}>
              {cell(images[1]!, (COLLAGE_HEIGHT - HAIRLINE) / 2, false)}
              {cell(images[2]!, (COLLAGE_HEIGHT - HAIRLINE) / 2, false)}
            </View>
          </View>
        ) : (
          rows.map((row) => (
            <View key={row[0]!.id} layout={{ flexDirection: "row", gap: HAIRLINE }}>
              {row.map((attachment) =>
                cell(attachment, images.length === 2 ? COLLAGE_HEIGHT : COLLAGE_HEIGHT / 2, true),
              )}
            </View>
          ))
        )}
        <MediaBorder radius={MEDIA_RADIUS} />
      </View>
    );
  }

  return (
    <View layout={{ alignItems: "flex-end", gap: 8 }}>
      {attachments.map((attachment) =>
        isImageAttachment(attachment) ? (
          <View
            key={attachment.id}
            layout={{ overflow: "hidden" }}
            style={{ cornerRadius: MEDIA_RADIUS }}
          >
            <AttachmentImage
              threadRef={props.threadRef}
              attachment={attachment}
              gallery={images}
              views={views}
              fitWidth={props.maxWidth}
              cornerRadius={MEDIA_RADIUS}
              background={imageBackground}
            />
            <MediaBorder radius={MEDIA_RADIUS} />
          </View>
        ) : (
          // The player rounds its own frame.
          <AttachmentVideo
            key={attachment.id}
            environmentId={props.threadRef.environmentId}
            attachment={attachment}
            width={width}
            lone={attachments.length === 1}
          />
        ),
      )}
    </View>
  );
}

/**
 * apps/mobile's MessageAttachmentFile: a card with the file's icon, name, type and size that opens
 * its viewer. `download` adds the share button apps/mobile gives a message of only files.
 */
export function AttachmentFileCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly attachment: ChatAttachment;
  readonly maxWidth: number;
  readonly download?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { attachment } = props;
  const open = useOpenAttachment(props.threadRef);
  const url = useAssetUrlState(
    props.download ? props.threadRef.environmentId : null,
    attachmentResource(attachment),
  );
  const duration = voiceMessageDuration(attachment);
  if (duration !== null) {
    return (
      <Pressable onPress={() => open(attachment)} layout={{ alignSelf: "flex-start" }}>
        <VoiceMessage duration={duration} />
      </Pressable>
    );
  }
  const extension = attachment.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase();
  const typeLabel = extension ?? m(msg({ context: "generic file type label" })`File`);
  const detail =
    attachment.sizeBytes > 0
      ? `${typeLabel} · ${formatAttachmentSize(attachment.sizeBytes, m, locale)}`
      : typeLabel;
  const share = () => {
    if (url._tag !== "Success") return;
    if (attachment.sizeBytes > SHARE_FILE_MAX_BYTES) shareUrl(url.url);
    else void shareMediaUrl(url.url, { name: attachment.name, mimeType: attachment.mimeType }, m);
  };
  return (
    <View
      layout={{
        width: Math.min(FILE_CARD_WIDTH, props.maxWidth),
        flexDirection: "row",
        alignItems: "center",
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{ background: theme.card, borderColor: theme.border, cornerRadius: 12 }}
    >
      <Pressable
        onPress={() => open(attachment)}
        layout={{
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          padding: 12,
        }}
      >
        <View
          layout={{ width: 40, height: 48, alignItems: "center", justifyContent: "center" }}
          style={{ background: theme.subtle, cornerRadius: 8 }}
        >
          <Icon name={fileIconName(attachment.name)} size={26} color={theme.secondary} />
        </View>
        <View layout={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground} numberOfLines={2}>
            {attachment.name}
          </Text>
          <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="label">
            {detail}
          </Text>
        </View>
        <Icon name="chevron.right" size={12} color={theme.muted} />
      </Pressable>
      {props.download ? (
        <Pressable
          onPress={share}
          accessibilityTitle={m(msg`Download ${{ name: attachment.name }}`)}
          layout={{
            width: 44,
            minHeight: 44,
            marginRight: 4,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name="arrow.down"
            size={16}
            color={url._tag === "Success" ? theme.muted : theme.tertiary}
          />
        </Pressable>
      ) : null}
    </View>
  );
}
