import {
  ACTIONS_TILE,
  CAMERA_TILE,
  SECRET_TILE,
  attachmentAddLabel,
  attachmentAddingLabel,
  attachmentDeniedNote,
  attachmentLimitedNote,
  attachmentPhotoAccessibilityLabel,
  buildPhotoSheetTiles,
  countSelectedMedia,
  formatVideoDuration,
  gridForWidth,
  initialGridFrame,
  limitedAccessCardCopy,
  shouldBeginPhotoDragSelection,
  shouldShowLimitedAccessCard,
  type FeedPhoto,
  type PhotoSheetTile,
} from "@t3tools/client-runtime/attachment-picker";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { Image as ExpoImage } from "expo-image";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Linking,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import {
  PhotoGridDrag,
  PhotoThumbnail,
  SheetDetents,
  chooseMorePhotos,
} from "../../native/attachmentPicker";
import { ActionTile, SecretTile } from "./ActionTile";
import { PersistentCameraStage } from "./CameraStage";
import type { AttachmentSession } from "./useAttachmentSession";

const GAP = 2;
const FOOT_HEIGHT = 48;
const HEADER_TOP = 14;
const HEADER_BOTTOM = 8;
const HEADER_CONTROL = 44;
const INITIAL_GRID_TOP = HEADER_TOP + HEADER_CONTROL + HEADER_BOTTOM;

function sidePadding(insets: { readonly left: number; readonly right: number }, base = 0) {
  return {
    paddingLeft: Math.max(0, insets.left) + base,
    paddingRight: Math.max(0, insets.right) + base,
  };
}

function PhotoTile(props: {
  readonly photo: FeedPhoto;
  readonly side: number;
  readonly order: number | null;
  readonly onPress: (id: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { colors } = useControlTheme();
  const isChosen = props.order !== null && props.order > 0;
  const isVideo = props.photo.mediaType === "video";
  const durationLabel = isVideo ? formatVideoDuration(props.photo.duration) || "0:00" : "";
  return (
    <Pressable
      testID="attachment-photo"
      accessibilityRole="button"
      accessibilityLabel={attachmentPhotoAccessibilityLabel(props.photo, locale, m)}
      accessibilityValue={
        isChosen ? { text: gt`Chosen, number ${{ order: props.order }}` } : undefined
      }
      accessibilityState={{ selected: isChosen }}
      onPress={() => props.onPress(props.photo.id)}
      className={props.photo.capturing ? undefined : "bg-secondary"}
      style={({ pressed }) => ({
        width: props.side,
        height: props.side,
        backgroundColor: props.photo.capturing ? "#111111" : undefined,
        opacity: pressed ? 0.85 : 1,
      })}
    >
      {props.photo.capturing ? (
        <View style={[StyleSheet.absoluteFill, styles.capturing]}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
      ) : props.photo.uri ? (
        <ExpoImage
          source={{ uri: props.photo.uri }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          transition={100}
        />
      ) : PhotoThumbnail ? (
        <PhotoThumbnail photoId={props.photo.id} style={StyleSheet.absoluteFill} />
      ) : null}
      {isChosen ? <View style={[StyleSheet.absoluteFill, styles.dim]} /> : null}
      {isVideo ? (
        <View pointerEvents="none" style={styles.durationBadge}>
          <Text maxFontSizeMultiplier={1} className="font-t3-semibold" style={styles.durationText}>
            {durationLabel}
          </Text>
        </View>
      ) : null}
      {props.order !== null ? (
        <View
          style={[
            styles.badge,
            isChosen && { backgroundColor: colors["--color-prominent-action"] ?? "#0A84FF" },
          ]}
        >
          {isChosen ? (
            <Text maxFontSizeMultiplier={1} className="font-t3-semibold" style={styles.badgeNumber}>
              {props.order}
            </Text>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

function SheetHeaderBar(props: {
  readonly session: AttachmentSession;
  readonly insets: { readonly left: number; readonly right: number };
}) {
  const gt = useGT();
  const { isBusy, photoActions } = props.session;
  return (
    <View
      className="flex-row items-center border-b border-border-subtle"
      style={[styles.header, sidePadding(props.insets, 10)]}
    >
      <View style={styles.headerSide}>
        <Pressable
          testID="attachment-close"
          accessibilityRole="button"
          accessibilityLabel={gt`Close`}
          onPress={props.session.close}
          style={({ pressed }) => [styles.closeButton, pressed && { opacity: 0.6 }]}
        >
          <SymbolView
            name="xmark"
            size={18}
            weight="medium"
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
        </Pressable>
      </View>
      <View style={styles.headerCenter} pointerEvents="none">
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          className="font-t3-semibold text-base text-foreground"
        >
          {gt({ context: "verb, sheet title for attaching photos and files" })`Attach`}
        </Text>
      </View>
      <View style={[styles.headerSide, styles.headerRight]}>
        {photoActions.includes("library") ? (
          <Pressable
            testID="attachment-library"
            accessibilityRole="button"
            accessibilityLabel={gt`Library`}
            accessibilityHint={
              props.session.request.allowVideos
                ? gt`Opens all your photos and videos, with albums and search`
                : gt`Opens all your photos, with albums and search`
            }
            disabled={isBusy}
            onPress={props.session.openLibrary}
            style={({ pressed }) => [
              styles.libraryButton,
              { opacity: isBusy ? 0.4 : pressed ? 0.6 : 1 },
            ]}
          >
            <Text numberOfLines={1} className="font-t3-medium text-sm text-foreground-muted">
              {gt({ context: "noun, button opening the full system photo library" })`Library`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function AccessBanner(props: {
  readonly text: string;
  readonly action?: string | undefined;
  readonly onPress?: (() => void) | undefined;
  readonly insets: { readonly left: number; readonly right: number };
}) {
  return (
    <View style={[styles.note, sidePadding(props.insets, 16)]}>
      <Text className="flex-1 text-xs text-foreground-muted">{props.text}</Text>
      {props.action ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.action}
          hitSlop={12}
          onPress={props.onPress}
        >
          <Text className="font-t3-semibold text-xs text-foreground">{props.action}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function AccessNote(props: {
  readonly session: AttachmentSession;
  readonly insets: { readonly left: number; readonly right: number };
  readonly showLimitedCard: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { photoAccess, photoActions } = props.session;
  const allowVideos = props.session.request.allowVideos;
  if (!photoAccess) return null;
  if (photoActions.includes("manage")) {
    if (props.showLimitedCard) return null;
    return (
      <AccessBanner
        text={attachmentLimitedNote(m, { allowVideos })}
        action={gt`Manage`}
        onPress={() => void chooseMorePhotos()}
        insets={props.insets}
      />
    );
  }
  const denied = attachmentDeniedNote(
    { canScan: props.session.canScan, allowFiles: props.session.request.allowFiles, allowVideos },
    m,
  );
  if (photoActions.includes("settings")) {
    return (
      <AccessBanner
        text={denied}
        action={gt`Settings`}
        onPress={() => void Linking.openSettings()}
        insets={props.insets}
      />
    );
  }
  if (photoAccess.kind === "none") {
    return photoAccess.reason === "restricted" ? (
      <AccessBanner text={denied} insets={props.insets} />
    ) : null;
  }
  return props.session.photosLoaded && props.session.photos.length === 0 ? (
    <AccessBanner
      text={
        allowVideos
          ? gt`Your recent photos and videos will show here.`
          : gt`Your recent photos will show here.`
      }
      insets={props.insets}
    />
  ) : null;
}

function LimitedAccessCard(props: { readonly hasLibrary: boolean; readonly allowVideos: boolean }) {
  const m = useMessages();
  const copy = limitedAccessCardCopy(
    { hasLibrary: props.hasLibrary, allowVideos: props.allowVideos },
    m,
  );
  return (
    <View testID="attachment-limited-card" style={styles.limitedWrap}>
      <View className="w-full max-w-[420px] items-center gap-2 rounded-[20px] border border-border-subtle bg-card px-5 py-5">
        <SymbolView
          name="checkmark.shield"
          size={22}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <Text
          accessibilityRole="header"
          className="text-center font-t3-semibold text-sm text-foreground"
        >
          {copy.title}
        </Text>
        <Text className="text-center text-xs leading-5 text-foreground-muted">{copy.body}</Text>
        <Pressable
          testID="attachment-manage-photos"
          accessibilityRole="button"
          accessibilityLabel={copy.action}
          accessibilityHint={copy.actionHint}
          onPress={() => void chooseMorePhotos()}
          className="mt-2 min-h-[44px] self-stretch items-center justify-center rounded-full border border-border-subtle bg-secondary px-5 active:opacity-75"
        >
          <Text numberOfLines={1} className="font-t3-semibold text-sm text-foreground">
            {copy.action}
          </Text>
        </Pressable>
        {copy.caption ? (
          <Text className="text-center text-2xs text-foreground-muted">{copy.caption}</Text>
        ) : null}
      </View>
    </View>
  );
}

function SheetFoot(props: {
  readonly session: AttachmentSession;
  readonly bottom: number;
  readonly insets: { readonly left: number; readonly right: number };
}) {
  const m = useMessages();
  const { selection, held, photos, isBusy, download, notice } = props.session;
  const count = selection.length + held;
  if (count === 0 && !isBusy && !notice) return null;

  const counts = countSelectedMedia(selection, photos);
  const actionLabel = isBusy
    ? attachmentAddingLabel(download, m)
    : attachmentAddLabel({ photos: counts.photos, videos: counts.videos, others: held }, m);

  return (
    <View
      style={[styles.foot, { bottom: props.bottom }, sidePadding(props.insets, 16)]}
      pointerEvents="box-none"
    >
      {notice ? (
        <View
          pointerEvents="none"
          className="max-w-[420px] rounded-2xl border border-border-subtle bg-card px-4 py-2.5"
        >
          <Text accessibilityLiveRegion="polite" className="text-center text-xs text-foreground">
            {notice}
          </Text>
        </View>
      ) : null}
      {count > 0 || isBusy ? (
        <Pressable
          testID="attachment-add"
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          accessibilityState={{ busy: isBusy }}
          disabled={isBusy}
          onPress={props.session.add}
          className="flex-row items-center gap-2 rounded-full bg-primary px-6 active:opacity-85 disabled:opacity-70"
          style={styles.add}
        >
          {isBusy ? (
            <ActivityIndicator color="#FFFFFF" />
          ) : (
            <SymbolView
              name="checkmark"
              size={16}
              weight="semibold"
              tintColorClassName="accent-primary-foreground"
              type="monochrome"
            />
          )}
          <Text className="font-t3-semibold text-sm text-primary-foreground">{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function PhotoGridBody(props: {
  readonly session: AttachmentSession;
  readonly tiles: readonly PhotoSheetTile[];
  readonly columns: number;
  readonly side: number;
  readonly gridTop: number;
  readonly footBottom: number;
  readonly hasFoot: boolean;
  readonly showLimitedCard: boolean;
  readonly isCameraFull: boolean;
  readonly insets: { readonly left: number; readonly right: number };
  readonly onGridLayout: (y: number, width: number) => void;
}) {
  const { session, tiles, columns, side } = props;
  const listRef = useRef<LegendListRef>(null);
  const [scrollY] = useState(() => new Animated.Value(0));
  const dragEnabled = shouldBeginPhotoDragSelection({
    limit: session.limit,
    isBusy: session.isBusy,
    photoCount: session.photos.length,
  });
  const leadingCount = Math.max(0, tiles.length - session.photos.length);
  const bottomAutoScrollInset = props.hasFoot
    ? props.footBottom + FOOT_HEIGHT + 16
    : props.footBottom;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to reveal freshly captured photo tile at the front of recents
  useEffect(() => {
    if (session.captureCount > 0) listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, [session.captureCount]);

  const list = (
    <LegendList
      ref={listRef}
      renderScrollComponent={NativeScrollView}
      data={tiles}
      extraData={session}
      numColumns={columns}
      estimatedItemSize={Math.max(96, Math.round(side))}
      keyExtractor={(tile) => (typeof tile === "string" ? tile : tile.id)}
      renderItem={({ item }) => {
        if (item === CAMERA_TILE) {
          return (
            <View
              style={{ width: side, height: side }}
              accessible={false}
              importantForAccessibility="no"
            />
          );
        }
        if (item === ACTIONS_TILE) {
          return (
            <ActionTile
              side={side}
              canScan={session.canScan}
              allowFiles={session.request.allowFiles}
              disabled={session.isBusy}
              onScan={session.scanDocument}
              onFiles={session.chooseFiles}
            />
          );
        }
        if (item === SECRET_TILE) {
          return <SecretTile side={side} disabled={session.isBusy} onPress={session.openSecret} />;
        }
        return (
          <PhotoTile
            photo={item}
            side={side}
            order={session.limit === 1 ? null : session.selection.indexOf(item.id) + 1}
            onPress={session.select}
          />
        );
      }}
      ListFooterComponent={
        props.showLimitedCard ? (
          <LimitedAccessCard
            hasLibrary={session.photoActions.includes("library")}
            allowVideos={session.request.allowVideos}
          />
        ) : undefined
      }
      onScroll={({ nativeEvent }) => {
        scrollY.setValue(nativeEvent.contentOffset.y);
      }}
      scrollEventThrottle={16}
      onEndReached={session.loadMorePhotos}
      onEndReachedThreshold={1.5}
      columnWrapperStyle={{ gap: GAP }}
      contentContainerStyle={{
        paddingTop: GAP,
        paddingBottom: bottomAutoScrollInset,
      }}
      contentInsetAdjustmentBehavior="never"
    />
  );

  return (
    <>
      <View
        className="flex-1"
        style={sidePadding(props.insets)}
        onLayout={({ nativeEvent }) => {
          props.onGridLayout(nativeEvent.layout.y, nativeEvent.layout.width);
        }}
      >
        {PhotoGridDrag ? (
          <PhotoGridDrag
            style={styles.dragHost}
            dragEnabled={dragEnabled}
            columns={columns}
            tileSize={side}
            gap={GAP}
            leadingCount={leadingCount}
            photoCount={session.photos.length}
            contentInsetLeft={0}
            contentInsetTop={GAP}
            bottomAutoScrollInset={bottomAutoScrollInset}
            onDragSelect={({ nativeEvent }) => {
              if (nativeEvent.phase === "began") {
                session.beginDragSelect(nativeEvent.anchorIndex, nativeEvent.currentIndex);
              } else if (nativeEvent.phase === "changed") {
                session.updateDragSelect(nativeEvent.currentIndex);
              } else {
                session.endDragSelect();
              }
            }}
          >
            {list}
          </PhotoGridDrag>
        ) : (
          list
        )}
      </View>
      <PersistentCameraStage
        session={session}
        isExpanded={props.isCameraFull}
        stageTop={props.gridTop}
        tileTop={GAP}
        side={side}
        scrollY={scrollY}
        onExpand={session.openFullCamera}
        onBack={session.closeFullCamera}
      />
    </>
  );
}

export function PhotoSheet(props: { readonly session: AttachmentSession }) {
  const { session } = props;
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const [gridLayout, setGridLayout] = useState(() => ({
    top: INITIAL_GRID_TOP,
    outerWidth: windowWidth,
  }));

  const isCameraFull = session.mode.kind === "fullCamera";
  const showActionsTile = session.canScan || session.request.allowFiles;
  const gridFrame = initialGridFrame(gridLayout.outerWidth, gridLayout.top, insets);
  const { columns, side } = gridForWidth(gridFrame.width, { gap: GAP });

  const tiles = buildPhotoSheetTiles(session.photos, {
    showActionsTile,
    showSecretTile: session.canAddSecret,
  });
  const showLimitedCard = shouldShowLimitedAccessCard({
    hasManageAction: session.photoActions.includes("manage"),
    tileCount: tiles.length,
    columns,
    photosLoaded: session.photosLoaded,
  });
  const footBottom = Math.max(insets.bottom, 16);
  const hasFoot =
    session.selection.length + session.held > 0 || session.isBusy || session.notice !== null;

  return (
    <View testID="attachment-sheet" className="flex-1 bg-sheet">
      {SheetDetents ? <SheetDetents expanded={isCameraFull} style={styles.detents} /> : null}
      <SheetHeaderBar session={session} insets={insets} />
      <AccessNote session={session} insets={insets} showLimitedCard={showLimitedCard} />
      {gridFrame.width > 0 ? (
        <PhotoGridBody
          key={columns}
          session={session}
          tiles={tiles}
          columns={columns}
          side={side}
          gridTop={gridFrame.top}
          footBottom={footBottom}
          hasFoot={hasFoot}
          showLimitedCard={showLimitedCard}
          isCameraFull={isCameraFull}
          insets={insets}
          onGridLayout={(y, width) => {
            setGridLayout((prev) =>
              prev.top === y && prev.outerWidth === width ? prev : { top: y, outerWidth: width },
            );
          }}
        />
      ) : (
        <View
          className="flex-1"
          style={sidePadding(insets)}
          onLayout={({ nativeEvent }) => {
            const { y, width } = nativeEvent.layout;
            setGridLayout((prev) =>
              prev.top === y && prev.outerWidth === width ? prev : { top: y, outerWidth: width },
            );
          }}
        />
      )}
      {!isCameraFull ? <SheetFoot session={session} bottom={footBottom} insets={insets} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  detents: { position: "absolute", width: 0, height: 0 },
  dragHost: { flex: 1 },
  header: {
    paddingTop: HEADER_TOP,
    paddingBottom: HEADER_BOTTOM,
  },
  headerSide: { minWidth: 72, alignItems: "flex-start", justifyContent: "center" },
  headerRight: { alignItems: "flex-end" },
  headerCenter: { flex: 1, alignItems: "center", justifyContent: "center" },
  closeButton: {
    width: HEADER_CONTROL,
    height: HEADER_CONTROL,
    alignItems: "center",
    justifyContent: "center",
  },
  libraryButton: {
    minHeight: HEADER_CONTROL,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  note: { flexDirection: "row", alignItems: "center", gap: 16, paddingVertical: 10 },
  limitedWrap: { paddingHorizontal: 16, paddingTop: 20, alignItems: "center" },
  capturing: { alignItems: "center", justifyContent: "center" },
  dim: { backgroundColor: "rgba(0, 0, 0, 0.2)" },
  badge: {
    position: "absolute",
    top: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: "#FFFFFF",
    backgroundColor: "rgba(0, 0, 0, 0.25)",
    alignItems: "center",
    justifyContent: "center",
  },
  badgeNumber: { color: "#FFFFFF", fontSize: 13, lineHeight: 18 },
  durationBadge: {
    position: "absolute",
    right: 5,
    bottom: 5,
    borderRadius: 4,
    backgroundColor: "rgba(0, 0, 0, 0.65)",
    paddingHorizontal: 5,
    paddingVertical: 1.5,
  },
  durationText: { color: "#FFFFFF", fontSize: 11, lineHeight: 14 },
  foot: { position: "absolute", left: 0, right: 0, alignItems: "center", gap: 8 },
  add: { minHeight: FOOT_HEIGHT },
});
