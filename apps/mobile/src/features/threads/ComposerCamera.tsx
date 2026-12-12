import { Camera, CameraView, type CameraType } from "expo-camera";
import type { ImagePickerResult } from "expo-image-picker";
import { useGT } from "gt-react-native";
import { use, useEffect, useRef, useState, type RefObject } from "react";
import {
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { OverlayPortal } from "../../components/ui/OverlayPortal";
import { useHardwareBack } from "../../lib/backHandler";
import { removeTemporaryPhoto } from "../../lib/composerImages";
import { deriveMenuHorizontalPlacement } from "../../lib/menu-placement";
import * as Dialog from "../../components/ui/Dialog";
import { WindowHingeContext } from "../../native/window-hinge-context";

const CameraOverlay = Platform.OS === "ios" ? FullWindowOverlay : OverlayPortal;

type Capture = {
  resolve: (result: ImagePickerResult | null) => boolean;
  reject: (error: unknown) => void;
};

type CameraPopover = {
  request: Capture;
  anchorX: number;
  anchorY: number;
};

export function useComposerCamera(anchor: RefObject<ViewInstance | null>) {
  const gt = useGT();
  const pending = useRef<Capture | null>(null);
  const [capture, setCapture] = useState<CameraPopover | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the draft operation if the composer disappears during permission or capture
  useEffect(
    () => () => {
      pending.current?.resolve(null);
    },
    [],
  );

  const takePhoto = () => {
    if (pending.current) return Promise.resolve(null);
    const { promise, resolve, reject } = Promise.withResolvers<ImagePickerResult | null>();
    const request: Capture = {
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
        if (!anchor.current) {
          request.resolve(null);
          return;
        }
        const { x: anchorX, y: anchorY } = anchor.current.getBoundingClientRect();
        setCapture({ request, anchorX, anchorY });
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

  return { camera: capture && <ComposerCamera {...capture} />, takePhoto };
}

function ComposerCamera({ request, anchorX, anchorY }: CameraPopover) {
  const { width: overlayWidth, height: overlayHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const desiredWidth = Math.min(
    180,
    Math.max(0, overlayHeight - insets.top - insets.bottom - 24) * 0.75,
  );
  const { left, width } = deriveMenuHorizontalPlacement({
    anchorX,
    anchorWidth: desiredWidth,
    overlayWidth,
    desiredWidth,
    margin: 12,
    hinge: use(WindowHingeContext),
  });
  const height = (width * 4) / 3;
  const top = Math.max(
    insets.top + 12,
    Math.min(anchorY - 12, overlayHeight - insets.bottom - 12) - height,
  );
  const gt = useGT();
  const camera = useRef<CameraView>(null);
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
  useHardwareBack(true, () => {
    close();
    return true;
  });
  const shoot = async () => {
    if (phase !== "ready" || !camera.current) return;
    setPhase("capturing");
    try {
      const { uri, width, height } = await camera.current.takePictureAsync({ quality: 0.9 });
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
    <CameraOverlay unstable_accessibilityContainerViewIsModal>
      <View className="flex-1" accessibilityViewIsModal onAccessibilityEscape={close}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Cancel`}
          style={StyleSheet.absoluteFill}
          onPress={close}
        />
        <View
          className="absolute rounded-[24px] bg-black shadow-lg"
          style={{ top, left, width, height }}
        >
          <View className="flex-1 items-center justify-end overflow-hidden rounded-[24px] pb-3">
            <CameraView
              ref={camera}
              key={facing}
              facing={facing}
              responsiveOrientationWhenOrientationLocked
              style={StyleSheet.absoluteFill}
              onCameraReady={() =>
                setPhase((current) => (current === "starting" ? "ready" : current))
              }
              onMountError={(error) => {
                if (facing === "back" && phase === "starting") {
                  setFacing("front");
                } else {
                  request.reject(error);
                }
              }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Take Photo`}
              disabled={phase !== "ready"}
              onPress={() => void shoot()}
              className="size-14 items-center justify-center rounded-full border-[3px] border-white bg-black/25 active:opacity-70 disabled:opacity-50"
            >
              <View className="size-11 rounded-full bg-white" />
            </Pressable>
          </View>
        </View>
      </View>
    </CameraOverlay>
  );
}
