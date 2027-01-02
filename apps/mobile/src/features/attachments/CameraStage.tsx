import * as Haptics from "expo-haptics";
import { Image as ExpoImage } from "expo-image";
import { useGT } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { CameraPreview, PhotoThumbnail } from "../../native/attachmentPicker";
import type { AttachmentSession } from "./useAttachmentSession";

const INK = "#FFFFFF";
const CONTROL = 44;
const SHUTTER_FLASH_MS = 140;
const FULL_CAMERA_COLLAPSE_MS = 90;

function triggerShutterHaptic() {
  if (Platform.OS === "android") {
    void Haptics.performAndroidHapticsAsync(Haptics.AndroidHaptics.Confirm).catch(() => undefined);
  } else if (Platform.OS === "ios") {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
  }
}

function useShutterFlash() {
  const [opacity] = useState(() => new Animated.Value(0));
  const flash = () => {
    opacity.stopAnimation();
    opacity.setValue(0.85);
    Animated.timing(opacity, {
      toValue: 0,
      duration: SHUTTER_FLASH_MS,
      useNativeDriver: true,
    }).start();
  };
  return { opacity, flash };
}

interface CameraSignDescriptor {
  readonly icon: AppSymbolName;
  readonly title: string;
  readonly hint: string;
  readonly onPress?: (() => void) | undefined;
}

function useCameraSign(session: AttachmentSession): CameraSignDescriptor | null {
  const gt = useGT();
  switch (session.access?.camera) {
    case "unavailable":
      return {
        icon: "slash.circle",
        title: gt`No Camera`,
        hint: gt`This device has no camera.`,
      };
    case "restricted":
      return {
        icon: "slash.circle",
        title: gt`Camera Off`,
        hint: gt`This device does not allow the camera.`,
      };
    case "denied":
      return {
        icon: "slash.circle",
        title: gt`Camera Off`,
        hint: gt`Opens Settings, where you can allow the camera.`,
        onPress: () => void Linking.openSettings(),
      };
    default:
      break;
  }
  if (session.camera.state.status === "paused") {
    return {
      icon: "pause.circle",
      title: gt`Paused`,
      hint: session.camera.state.reason ?? gt`The camera is paused.`,
    };
  }
  if (session.camera.state.status === "failed") {
    return {
      icon: "camera",
      title: gt`Try Again`,
      hint: session.camera.state.reason ?? "",
      onPress: session.camera.retry,
    };
  }
  return null;
}

function cameraOverlayInsets(insets: {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}) {
  const left = Math.max(0, insets.left);
  const right = Math.max(0, insets.right);
  const top = Platform.OS === "android" ? Math.max(0, insets.top) : 0;
  const bottom = Math.max(insets.bottom, 16) + 8;
  return {
    left,
    right,
    back: { top: 16 + top, left: 16 + left },
    recordVideo: { top: 16 + top, right: 16 + right },
    notice: { top: 72 + top, paddingLeft: left + 16, paddingRight: right + 16 },
    controls: { paddingLeft: left, paddingRight: right, paddingBottom: bottom },
    sign: { paddingLeft: left + 8, paddingRight: right + 8 },
  };
}

function CameraSign(props: {
  readonly sign: CameraSignDescriptor;
  readonly safeSides?: { readonly paddingLeft: number; readonly paddingRight: number } | undefined;
}) {
  const { sign } = props;
  return (
    <Pressable
      testID="attachment-camera-sign"
      accessibilityRole={sign.onPress ? "button" : "text"}
      accessibilityLabel={sign.title}
      accessibilityHint={sign.hint}
      disabled={!sign.onPress}
      onPress={sign.onPress}
      style={[StyleSheet.absoluteFill, styles.sign, props.safeSides]}
    >
      <SymbolView name={sign.icon} size={24} tintColor={INK} type="monochrome" />
      <Text className="font-t3-medium text-xs" style={{ color: INK }}>
        {sign.title}
      </Text>
    </Pressable>
  );
}

function Shutter(props: {
  readonly side: number;
  readonly session: AttachmentSession;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      testID="attachment-shutter"
      accessibilityRole="button"
      accessibilityLabel={gt`Take Photo`}
      accessibilityHint={
        props.session.keepCapturedInFeed
          ? gt`Takes a photo and selects it`
          : gt`Takes a photo and adds it`
      }
      hitSlop={8}
      disabled={props.session.isBusy}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.shutter,
        {
          width: props.side,
          height: props.side,
          borderRadius: props.side / 2,
          opacity: props.session.isBusy ? 0.6 : pressed ? 0.85 : 1,
        },
      ]}
    >
      {({ pressed }) => <View style={[styles.shutterDisc, pressed && styles.shutterDiscPressed]} />}
    </Pressable>
  );
}

function RoundCameraButton(props: {
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly size: number;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      style={({ pressed }) => [styles.round, pressed && { opacity: 0.6 }]}
    >
      <SymbolView name={props.icon} size={props.size} tintColor={INK} type="monochrome" />
    </Pressable>
  );
}

function RecordVideoButton(props: { readonly disabled: boolean; readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      testID="attachment-record-video"
      accessibilityRole="button"
      accessibilityLabel={gt`Record Video`}
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.videoPill,
        { opacity: props.disabled ? 0.4 : pressed ? 0.6 : 1 },
      ]}
    >
      <SymbolView name="video" size={18} tintColor={INK} type="monochrome" />
      <Text className="font-t3-medium text-xs" style={{ color: INK }}>
        {gt({ context: "noun, button opening the video recorder" })`Video`}
      </Text>
    </Pressable>
  );
}

function FullCameraPhotosButton(props: {
  readonly session: AttachmentSession;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const latestPhoto = props.session.photos.find((photo) => !photo.capturing);
  const hasThumbnail = Boolean(latestPhoto && (latestPhoto.uri || PhotoThumbnail));
  const onPress = props.session.photoActions.includes("library")
    ? props.session.openLibrary
    : props.onBack;

  return (
    <Pressable
      testID="attachment-full-camera-photos"
      accessibilityRole="button"
      accessibilityLabel={gt`Photos`}
      accessibilityHint={gt`Opens your photos`}
      disabled={props.session.isBusy}
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        hasThumbnail && styles.photosThumbButton,
        { opacity: props.session.isBusy ? 0.4 : pressed ? 0.6 : 1 },
      ]}
    >
      {latestPhoto?.uri ? (
        <ExpoImage
          source={{ uri: latestPhoto.uri }}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
        />
      ) : latestPhoto && PhotoThumbnail ? (
        <PhotoThumbnail photoId={latestPhoto.id} style={StyleSheet.absoluteFill} />
      ) : (
        <SymbolView name="photo.on.rectangle.angled" size={20} tintColor={INK} type="monochrome" />
      )}
    </Pressable>
  );
}

/** Grid/card-row camera tile for Android's SourceSheet. */
export function CameraTile(props: {
  readonly side: number;
  readonly session: AttachmentSession;
  readonly onExpand: (() => void) | null;
}) {
  const gt = useGT();
  const sign = useCameraSign(props.session);
  const isRunning = props.session.camera.state.status === "running";
  const shutterFlash = useShutterFlash();

  const onTakePhoto = () => {
    if (!props.session.takePhoto()) return;
    triggerShutterHaptic();
    shutterFlash.flash();
  };

  return (
    <View
      testID="attachment-camera-tile"
      style={[styles.tile, { width: props.side, height: props.side }]}
    >
      {CameraPreview && props.onExpand && !sign ? (
        <CameraPreview style={StyleSheet.absoluteFill} />
      ) : null}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, styles.flash, { opacity: shutterFlash.opacity }]}
      />
      {sign ? <CameraSign sign={sign} /> : null}
      {isRunning && props.onExpand ? (
        <>
          <Pressable
            testID="attachment-camera-expand"
            accessibilityRole="button"
            accessibilityLabel={gt`Expand Camera`}
            accessibilityHint={gt`Opens full-screen camera`}
            onPress={props.onExpand}
            style={StyleSheet.absoluteFill}
          />
          <View pointerEvents="none" style={styles.expandBadge}>
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={12}
              tintColor={INK}
              type="monochrome"
            />
          </View>
          <View style={styles.tileShutter} pointerEvents="box-none">
            <Shutter side={48} session={props.session} onPress={onTakePhoto} />
          </View>
        </>
      ) : null}
    </View>
  );
}

/** Full-screen camera modal content for Android's SourceSheet. */
export function FullCamera(props: {
  readonly session: AttachmentSession;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const overlay = cameraOverlayInsets(insets);
  const sign = useCameraSign(props.session);
  const { state } = props.session.camera;
  const shutterFlash = useShutterFlash();
  const collapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the brief post-shutter collapse timer on unmount
  useEffect(
    () => () => {
      if (collapseTimer.current !== null) clearTimeout(collapseTimer.current);
    },
    [],
  );

  const onTakePhoto = () => {
    if (!props.session.takePhoto()) return;
    triggerShutterHaptic();
    shutterFlash.flash();
    if (props.session.keepCapturedInFeed) {
      if (collapseTimer.current !== null) clearTimeout(collapseTimer.current);
      collapseTimer.current = setTimeout(() => {
        collapseTimer.current = null;
        props.onBack();
      }, FULL_CAMERA_COLLAPSE_MS);
    }
  };

  return (
    <View testID="attachment-full-camera" style={[StyleSheet.absoluteFill, styles.full]}>
      {CameraPreview && !sign ? <CameraPreview style={StyleSheet.absoluteFill} /> : null}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, styles.flash, { opacity: shutterFlash.opacity }]}
      />
      {sign ? <CameraSign sign={sign} safeSides={overlay.sign} /> : null}
      {props.session.notice ? (
        <View style={[styles.noticeWrap, overlay.notice]} pointerEvents="none">
          <View style={styles.notice}>
            <Text
              accessibilityLiveRegion="polite"
              className="text-center text-xs"
              style={{ color: INK }}
            >
              {props.session.notice}
            </Text>
          </View>
        </View>
      ) : null}
      <View style={[styles.back, overlay.back]}>
        <RoundCameraButton label={gt`Back`} icon="chevron.left" size={20} onPress={props.onBack} />
      </View>
      {props.session.request.allowVideos && !sign ? (
        <View style={[styles.recordVideo, overlay.recordVideo]}>
          <RecordVideoButton disabled={props.session.isBusy} onPress={props.session.recordVideo} />
        </View>
      ) : null}
      <View style={[styles.controls, overlay.controls]} pointerEvents="box-none">
        <View style={styles.controlSide}>
          <FullCameraPhotosButton session={props.session} onBack={props.onBack} />
        </View>
        {state.status === "running" ? (
          <Shutter side={72} session={props.session} onPress={onTakePhoto} />
        ) : (
          <View style={{ height: 72 }} />
        )}
        <View style={styles.controlSide}>
          {props.session.isBusy ? (
            <ActivityIndicator color={INK} />
          ) : state.status === "running" && state.canFlip ? (
            <RoundCameraButton
              label={gt`Flip Camera`}
              icon="camera.rotate"
              size={20}
              onPress={props.session.flipCamera}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

/**
 * Single persistent camera surface for iOS PhotoSheet: keeps one CameraPreview mounted across
 * tile <-> full-screen transitions so expanding or collapsing has zero black flash.
 */
export function PersistentCameraStage(props: {
  readonly session: AttachmentSession;
  readonly isExpanded: boolean;
  readonly stageTop: number;
  readonly tileTop: number;
  readonly side: number;
  readonly scrollY: Animated.Value;
  readonly onExpand: () => void;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const overlay = cameraOverlayInsets(insets);
  const sign = useCameraSign(props.session);
  const { state } = props.session.camera;
  const isRunning = state.status === "running";
  const shutterFlash = useShutterFlash();
  const collapseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [collapseFactor] = useState(() => new Animated.Value(props.isExpanded ? 0 : -1));
  const [tileTranslateY] = useState(() => Animated.multiply(props.scrollY, collapseFactor));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates the UI-thread scroll multiplier synchronously on expand/collapse
  useLayoutEffect(() => {
    collapseFactor.setValue(props.isExpanded ? 0 : -1);
  }, [props.isExpanded, collapseFactor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending post-capture collapse timer when leaving full-screen camera
  useEffect(() => {
    if (!props.isExpanded && collapseTimer.current !== null) {
      clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
  }, [props.isExpanded]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleans up collapse timer on unmount
  useEffect(
    () => () => {
      if (collapseTimer.current !== null) clearTimeout(collapseTimer.current);
    },
    [],
  );

  const onTakeTilePhoto = () => {
    if (!props.session.takePhoto()) return;
    triggerShutterHaptic();
    shutterFlash.flash();
  };

  const onTakeFullPhoto = () => {
    if (!props.session.takePhoto()) return;
    triggerShutterHaptic();
    shutterFlash.flash();
    if (props.session.keepCapturedInFeed) {
      if (collapseTimer.current !== null) clearTimeout(collapseTimer.current);
      collapseTimer.current = setTimeout(() => {
        collapseTimer.current = null;
        props.onBack();
      }, FULL_CAMERA_COLLAPSE_MS);
    }
  };

  return (
    <View
      testID={props.isExpanded ? "attachment-full-camera" : undefined}
      accessibilityViewIsModal={props.isExpanded}
      pointerEvents={props.isExpanded ? "auto" : "box-none"}
      style={
        props.isExpanded
          ? [StyleSheet.absoluteFill, styles.full]
          : [styles.stageClip, { top: props.stageTop }]
      }
    >
      <Animated.View
        testID={props.isExpanded ? undefined : "attachment-camera-tile"}
        style={
          props.isExpanded
            ? [
                StyleSheet.absoluteFill,
                styles.full,
                { transform: [{ translateY: tileTranslateY }] },
              ]
            : [
                styles.tile,
                styles.stageTile,
                {
                  top: props.tileTop,
                  left: overlay.left,
                  width: props.side,
                  height: props.side,
                  transform: [{ translateY: tileTranslateY }],
                },
              ]
        }
      >
        {CameraPreview && !sign ? <CameraPreview style={StyleSheet.absoluteFill} /> : null}
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.flash, { opacity: shutterFlash.opacity }]}
        />
        {sign ? (
          <CameraSign sign={sign} safeSides={props.isExpanded ? overlay.sign : undefined} />
        ) : null}
        {props.isExpanded ? (
          <>
            {props.session.notice ? (
              <View style={[styles.noticeWrap, overlay.notice]} pointerEvents="none">
                <View style={styles.notice}>
                  <Text
                    accessibilityLiveRegion="polite"
                    className="text-center text-xs"
                    style={{ color: INK }}
                  >
                    {props.session.notice}
                  </Text>
                </View>
              </View>
            ) : null}
            <View style={[styles.back, overlay.back]}>
              <RoundCameraButton
                label={gt`Back`}
                icon="chevron.left"
                size={20}
                onPress={props.onBack}
              />
            </View>
            {props.session.request.allowVideos && !sign ? (
              <View style={[styles.recordVideo, overlay.recordVideo]}>
                <RecordVideoButton
                  disabled={props.session.isBusy}
                  onPress={props.session.recordVideo}
                />
              </View>
            ) : null}
            <View style={[styles.controls, overlay.controls]} pointerEvents="box-none">
              <View style={styles.controlSide}>
                <FullCameraPhotosButton session={props.session} onBack={props.onBack} />
              </View>
              {isRunning ? (
                <Shutter side={72} session={props.session} onPress={onTakeFullPhoto} />
              ) : (
                <View style={{ height: 72 }} />
              )}
              <View style={styles.controlSide}>
                {props.session.isBusy ? (
                  <ActivityIndicator color={INK} />
                ) : isRunning && state.canFlip ? (
                  <RoundCameraButton
                    label={gt`Flip Camera`}
                    icon="camera.rotate"
                    size={20}
                    onPress={props.session.flipCamera}
                  />
                ) : null}
              </View>
            </View>
          </>
        ) : isRunning ? (
          <>
            <Pressable
              testID="attachment-camera-expand"
              accessibilityRole="button"
              accessibilityLabel={gt`Expand Camera`}
              accessibilityHint={gt`Opens full-screen camera`}
              onPress={props.onExpand}
              style={StyleSheet.absoluteFill}
            />
            <View pointerEvents="none" style={styles.expandBadge}>
              <SymbolView
                name="arrow.up.left.and.arrow.down.right"
                size={12}
                tintColor={INK}
                type="monochrome"
              />
            </View>
            <View style={styles.tileShutter} pointerEvents="box-none">
              <Shutter side={48} session={props.session} onPress={onTakeTilePhoto} />
            </View>
          </>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  stageClip: { position: "absolute", left: 0, right: 0, bottom: 0, overflow: "hidden" },
  stageTile: { position: "absolute", left: 0 },
  tile: { backgroundColor: "#000000", overflow: "hidden" },
  flash: { backgroundColor: INK },
  sign: { alignItems: "center", justifyContent: "center", gap: 6, padding: 8 },
  expandBadge: {
    position: "absolute",
    top: 6,
    right: 6,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
    alignItems: "center",
    justifyContent: "center",
  },
  tileShutter: { position: "absolute", left: 0, right: 0, bottom: 10, alignItems: "center" },
  shutter: { borderWidth: 3, borderColor: INK, padding: 3 },
  shutterDisc: { flex: 1, borderRadius: 9999, backgroundColor: INK },
  shutterDiscPressed: { transform: [{ scale: 0.88 }] },
  full: { backgroundColor: "#000000" },
  round: {
    width: CONTROL,
    height: CONTROL,
    borderRadius: CONTROL / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  photosThumbButton: {
    overflow: "hidden",
    borderWidth: 1.5,
    borderColor: "rgba(255, 255, 255, 0.85)",
  },
  back: { position: "absolute", top: 16, left: 16 },
  recordVideo: { position: "absolute", top: 16, right: 16 },
  videoPill: {
    minHeight: CONTROL,
    paddingHorizontal: 14,
    borderRadius: CONTROL / 2,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  noticeWrap: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  notice: {
    maxWidth: "100%",
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: "rgba(0, 0, 0, 0.6)",
  },
  controls: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  controlSide: { flex: 1, alignItems: "center", justifyContent: "center" },
});
