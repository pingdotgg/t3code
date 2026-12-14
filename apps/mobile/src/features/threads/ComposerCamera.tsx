import { useIsFocused, useRoute } from "@react-navigation/native";
import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { Camera, CameraView, type CameraType } from "expo-camera";
import type { ImageManipulatorContext, ImageRef } from "expo-image-manipulator";
import type { ImagePickerResult } from "expo-image-picker";
import { useGT } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { Dimensions, Linking, Platform, Pressable, StyleSheet, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { CameraPanel } from "../../components/ui/CameraPanel";
import * as Dialog from "../../components/ui/Dialog";
import { removeTemporaryPhoto } from "../../lib/composerImages";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

type Capture = {
  resize: boolean;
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

  const takePhoto = (options?: { readonly resize?: boolean }) => {
    if (!active || pending.current) return Promise.resolve(null);
    const { promise, resolve, reject } = Promise.withResolvers<ImagePickerResult | null>();
    const request: Capture = {
      resize: options?.resize !== false,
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

  return { camera: capture && <ComposerCamera request={capture} />, takePhoto };
}

async function capturePhoto(camera: CameraView, previewRatio: number, resize: boolean) {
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
    const size = resize ? fitImageAttachmentSize({ width, height }) : null;
    if (size) edit.resize(size);
    framed = await edit.renderAsync();
    return await framed.saveAsync({ format: SaveFormat.JPEG, compress: 0.9 });
  } finally {
    framed?.release();
    edit?.release();
    photo.release();
  }
}

function ComposerCamera({ request }: { request: Capture }) {
  const overSheet = useRoute().name === "ThreadReviewComment";
  const gt = useGT();
  const camera = useRef<CameraView>(null);
  const previewRatio = useRef(0);
  const [facing, setFacing] = useState<CameraType>("back");
  const [phase, setPhase] = useState<"starting" | "ready" | "capturing">("starting");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- CameraX can stay pending without sending Expo a mount error.
  useEffect(() => {
    if (phase !== "starting") return;
    const timeout = setTimeout(() => {
      request.reject(new Error(`Timed out opening the ${facing} camera`));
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
    setPhase("capturing");
    try {
      const { uri, width, height } = await capturePhoto(
        camera.current,
        previewRatio.current,
        request.resize,
      );
      const accepted = request.resolve({
        canceled: false,
        assets: [
          { uri, width, height, type: "image", mimeType: "image/jpeg", fileName: "photo.jpg" },
        ],
      });
      if (!accepted) await removeTemporaryPhoto(uri);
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
          key={facing}
          facing={facing}
          responsiveOrientationWhenOrientationLocked
          onLayout={({ nativeEvent: { layout } }) => {
            previewRatio.current = layout.height > 0 ? layout.width / layout.height : 0;
          }}
          style={StyleSheet.absoluteFill}
          onCameraReady={() => setPhase((current) => (current === "starting" ? "ready" : current))}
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
        accessibilityLabel={gt`Take Photo`}
        disabled={phase !== "ready"}
        onPress={() => void shoot()}
        className="size-[80px] items-center justify-center rounded-full border-4 border-white bg-black/25 active:opacity-70 disabled:opacity-50"
      >
        <View className="size-[64px] rounded-full bg-white" />
      </Pressable>
    </CameraPanel>
  );
}
