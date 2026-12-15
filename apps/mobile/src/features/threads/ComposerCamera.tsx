import { useIsFocused, useRoute } from "@react-navigation/native";
import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { Camera, CameraView, type CameraType } from "expo-camera";
import type { ImageManipulatorContext, ImageRef } from "expo-image-manipulator";
import type { ImagePickerResult } from "expo-image-picker";
import { useGT } from "gt-react-native";
import { use, useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import { AppState, Dimensions, Linking, Platform, Pressable, StyleSheet, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { CameraPanel } from "../../components/ui/CameraPanel";
import * as Dialog from "../../components/ui/Dialog";
import { removeTemporaryCapture } from "../../lib/composerImages";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

type Capture = {
  readonly maxVideoBytes: number;
  resolve: (result: ImagePickerResult | null) => boolean;
  reject: (error: unknown) => void;
};

export function useComposerCamera() {
  const gt = useGT();
  const pending = useRef<Capture | null>(null);
  const [capture, setCapture] = useState<Capture | null>(null);

  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const active = useIsFocused() && tabActive;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a retained screen can lose focus while permission or capture is pending
  useEffect(() => {
    if (!active) return;
    return () => {
      pending.current?.resolve(null);
    };
  }, [active]);

  const captureMedia = (maxVideoBytes: number) => {
    if (!active || pending.current) return Promise.resolve(null);
    const { promise, resolve, reject } = Promise.withResolvers<ImagePickerResult | null>();
    const request: Capture = {
      maxVideoBytes,
      resolve(result) {
        if (pending.current !== request) return false;
        pending.current = null;
        setCapture(null);
        resolve(result);
        return true;
      },
      reject(error) {
        if (pending.current !== request) return;
        pending.current = null;
        setCapture(null);
        reject(error);
      },
    };
    pending.current = request;
    const open = async () => {
      let permission = await Camera.getCameraPermissionsAsync();
      if (pending.current !== request) return;
      if (!permission.granted && permission.canAskAgain) {
        permission = await Camera.requestCameraPermissionsAsync();
      }
      if (pending.current !== request) return;
      if (permission.granted) {
        void KeyboardController.dismiss();
        setCapture(request);
        return;
      }
      request.resolve(null);
      if (!permission.canAskAgain) {
        Dialog.alert(
          gt`Camera access needed`,
          gt`Camera access was denied for this app. Open Settings to enable it.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
          ],
        );
      }
    };
    void open().catch(request.reject);
    return promise;
  };

  return { camera: capture && <ComposerCamera request={capture} />, captureMedia };
}

async function capturePhoto(camera: CameraView, previewRatio: number) {
  if (Platform.OS !== "android") return camera.takePictureAsync({ quality: 0.9 });

  // Expo crops on iOS. Android's CameraX fills the preview but returns the whole sensor frame.
  const screen = Dimensions.get("screen");
  const landscapeScreen = screen.width > screen.height;
  const photo = await camera.takePictureAsync({ pictureRef: true });
  let edit: ImageManipulatorContext | undefined;
  let framed: ImageRef | undefined;
  try {
    const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
    // CameraX rotates the photo with the phone even when the display is locked.
    const landscapePhoto = photo.width > photo.height;
    const ratio = landscapePhoto === landscapeScreen ? previewRatio : 1 / previewRatio;
    const width = Math.min(photo.width, Math.round(photo.height * ratio));
    const height = Math.min(photo.height, Math.round(photo.width / ratio));
    edit = ImageManipulator.manipulate(photo);
    edit.crop({
      originX: Math.floor((photo.width - width) / 2),
      originY: Math.floor((photo.height - height) / 2),
      width,
      height,
    });
    const size = fitImageAttachmentSize({ width, height });
    if (size) edit.resize(size);
    framed = await edit.renderAsync();
    return await framed.saveAsync({ format: SaveFormat.JPEG, compress: 0.9 });
  } finally {
    framed?.release();
    edit?.release();
    photo.release();
  }
}

type Phase =
  | "starting"
  | "ready"
  | "capturing"
  | "permission"
  | "openingVideo"
  | "startingRecorder"
  | "recording"
  | "stopping";
type CameraEvent =
  | "photoReady"
  | "tap"
  | "hold"
  | "granted"
  | "release"
  | "videoReady"
  | "progress";

function transition(phase: Phase, event: CameraEvent): Phase {
  switch (event) {
    case "photoReady":
      return phase === "starting" ? "ready" : phase;
    case "tap":
      return phase === "ready" ? "capturing" : phase;
    case "hold":
      return phase === "ready" ? "permission" : phase;
    case "granted":
      return phase === "permission" ? "openingVideo" : phase;
    case "videoReady":
      return phase === "openingVideo" ? "startingRecorder" : phase;
    case "progress":
      return phase === "startingRecorder" ? "recording" : phase;
    case "release":
      if (phase === "permission") return "ready";
      if (phase === "openingVideo" || phase === "startingRecorder") return "starting";
      return phase === "recording" ? "stopping" : phase;
  }
}

function ComposerCamera({ request }: { request: Capture }) {
  const overSheet = useRoute().name === "ThreadReviewComment";
  const gt = useGT();
  const camera = useRef<CameraView>(null);
  const requestingMicrophone = useRef(false);
  const previewRatio = useRef(0);
  const [facing, setFacing] = useState<CameraType>("back");
  const [phase, dispatch] = useReducer(transition, "starting");
  const recording = phase === "startingRecorder" || phase === "recording";
  const video = phase === "openingVideo" || recording || phase === "stopping";
  const canRecord = request.maxVideoBytes > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the OS can stop the recorder and return a partial movie when the app backgrounds.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background" && !requestingMicrophone.current) request.resolve(null);
    });
    return () => subscription.remove();
  }, [request]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a microphone prompt can outlive the gesture that requested it.
  useEffect(() => {
    if (phase !== "permission") return;
    let current = true;
    const authorize = async () => {
      const permission = await Camera.getMicrophonePermissionsAsync();
      if (!current) return;
      if (permission.granted) return dispatch("granted");
      // Android's permission activity backgrounds the app and interrupts the original hold.
      let result = permission;
      if (permission.canAskAgain) {
        requestingMicrophone.current = true;
        result = await Camera.requestMicrophonePermissionsAsync().finally(() => {
          requestingMicrophone.current = false;
        });
      }
      if (current) dispatch("release");
      if (!result.granted && !result.canAskAgain && request.resolve(null)) {
        Dialog.alert(
          gt`Microphone access`,
          gt`Allow microphone access in Settings to record video with sound.`,
          [
            { text: gt`Cancel`, style: "cancel" },
            { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
          ],
        );
      }
    };
    void authorize().catch(request.reject);
    return () => {
      current = false;
    };
  }, [gt, phase, request]);

  const savingClip = useEffectEvent(() => phase === "stopping");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep the native recording alive only while the shutter is held.
  useEffect(() => {
    const recorder = camera.current;
    if (!recording || !recorder) return;
    let discarded = false;
    const record = async () => {
      const clip = await recorder.recordAsync({
        progressUpdateInterval: 0.1,
        // The container still needs room for metadata after the recorder reaches the limit.
        maxFileSize: Math.max(1, Math.floor(request.maxVideoBytes * 0.95)),
      });
      if (discarded) {
        if (clip) await removeTemporaryCapture(clip.uri);
        return;
      }
      if (!clip) return request.resolve(null);
      const mov = clip.uri.toLowerCase().endsWith(".mov");
      const accepted = request.resolve({
        canceled: false,
        assets: [
          {
            uri: clip.uri,
            type: "video",
            width: 0,
            height: 0,
            mimeType: mov ? "video/quicktime" : "video/mp4",
            fileName: mov ? "video.mov" : "video.mp4",
          },
        ],
      });
      if (!accepted) await removeTemporaryCapture(clip.uri);
    };
    void record().catch((error) => {
      if (!discarded) request.reject(error);
    });
    return () => {
      discarded = !savingClip();
      recorder.stopRecording();
    };
  }, [recording, request]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- CameraX can stay pending without sending Expo a mount error.
  useEffect(() => {
    if (phase === "ready" || phase === "permission" || phase === "recording") return;
    const timeout = setTimeout(() => {
      request.reject(new Error(`Timed out during ${phase} on the ${facing} camera`));
    }, 15_000);
    return () => clearTimeout(timeout);
  }, [facing, phase, request]);

  const close = () => {
    request.resolve(null);
  };
  const shoot = async () => {
    if (
      phase !== "ready" ||
      !camera.current ||
      (Platform.OS === "android" && !previewRatio.current)
    )
      return;
    dispatch("tap");
    try {
      const { uri, width, height } = await capturePhoto(camera.current, previewRatio.current);
      const accepted = request.resolve({
        canceled: false,
        assets: [
          { uri, width, height, type: "image", mimeType: "image/jpeg", fileName: "photo.jpg" },
        ],
      });
      if (!accepted) await removeTemporaryCapture(uri);
    } catch (error) {
      request.reject(error);
    }
  };
  return (
    <CameraPanel
      overSheet={overSheet}
      onClose={close}
      preview={
        <CameraView
          ref={camera}
          // Android unbinds all cameras when a view is destroyed. iOS only signals ready on mount.
          key={Platform.OS === "ios" && video ? "video" : facing}
          mode={video ? "video" : "picture"}
          mute={false}
          videoQuality="720p"
          facing={facing}
          responsiveOrientationWhenOrientationLocked
          onLayout={({ nativeEvent: { layout } }) => {
            previewRatio.current = layout.height > 0 ? layout.width / layout.height : 0;
          }}
          style={StyleSheet.absoluteFill}
          onCameraReady={() => dispatch(video ? "videoReady" : "photoReady")}
          onRecordingProgress={({ duration }) => {
            // Camera readiness can precede the first frame by hundreds of milliseconds.
            if (phase === "startingRecorder" && duration > 0) dispatch("progress");
          }}
          onMountError={(error) => {
            if (facing === "back" && phase === "starting") {
              setFacing("front");
            } else {
              request.reject(error);
            }
          }}
        />
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          phase === "recording"
            ? gt`Recording video`
            : canRecord
              ? gt`Tap for a photo or hold to record video with sound`
              : gt`Take Photo`
        }
        accessibilityActions={
          canRecord && phase === "ready"
            ? [{ name: "startVideo", label: gt`Record video` }]
            : phase === "recording"
              ? [{ name: "stopVideo", label: gt`Stop recording video` }]
              : undefined
        }
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === "startVideo" && canRecord) dispatch("hold");
          if (nativeEvent.actionName === "stopVideo" && recording) dispatch("release");
        }}
        disabled={phase === "starting" || phase === "capturing" || phase === "stopping"}
        delayLongPress={400}
        onLongPress={canRecord ? () => dispatch("hold") : undefined}
        onPressOut={() => dispatch("release")}
        onPress={() => (recording ? dispatch("release") : void shoot())}
        className="size-[80px] items-center justify-center rounded-full border-4 border-white bg-black/25 active:opacity-70 disabled:opacity-50"
      >
        <View
          className={
            phase === "recording"
              ? "size-[64px] rounded-full bg-red-500"
              : "size-[64px] rounded-full bg-white"
          }
        />
      </Pressable>
    </CameraPanel>
  );
}
