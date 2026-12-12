import { Camera, CameraView, type CameraType } from "expo-camera";
import type { ImagePickerResult } from "expo-image-picker";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Linking, Modal, Pressable, StyleSheet, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { removeTemporaryPhoto } from "../../lib/composerImages";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";

type Capture = {
  resolve: (result: ImagePickerResult | null) => boolean;
  reject: (error: unknown) => void;
};

export function useComposerCamera() {
  const gt = useGT();
  const pending = useRef<Capture | null>(null);
  const [capture, setCapture] = useState<Capture | null>(null);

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

function ComposerCamera({ request }: { request: Capture }) {
  const gt = useGT();
  const camera = useRef<CameraView>(null);
  const [facing, setFacing] = useState<CameraType>("back");
  const [canSwitch, setCanSwitch] = useState(true);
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
    <Modal
      animationType="none"
      presentationStyle="fullScreen"
      onRequestClose={close}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <SafeAreaProvider style={{ flex: 1, backgroundColor: "black" }}>
        <SafeAreaView style={{ flex: 1 }}>
          <View className="flex-1 overflow-hidden rounded-[24px]">
            <CameraView
              ref={camera}
              key={facing}
              facing={facing}
              responsiveOrientationWhenOrientationLocked
              ratio="4:3"
              style={StyleSheet.absoluteFill}
              onCameraReady={() =>
                setPhase((current) => (current === "starting" ? "ready" : current))
              }
              onMountError={(error) => {
                if (!canSwitch || phase !== "starting") {
                  request.reject(error);
                  return;
                }
                setCanSwitch(false);
                setFacing(facing === "back" ? "front" : "back");
              }}
            />
            {phase === "starting" ? (
              <AppActivityIndicator color="white" style={StyleSheet.absoluteFill} />
            ) : null}
          </View>
          <View className="flex-row items-center justify-evenly py-6">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Cancel`}
              onPress={close}
              className="size-[48px] items-center justify-center rounded-full bg-white/15 active:opacity-70"
            >
              <SymbolView name="xmark" size={22} tintColor="white" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Take Photo`}
              disabled={phase !== "ready"}
              onPress={() => void shoot()}
              className="size-[76px] items-center justify-center rounded-full border-[3px] border-white active:opacity-70 disabled:opacity-50"
            >
              <View className="size-[62px] rounded-full bg-white" />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Switch camera`}
              disabled={!canSwitch || phase !== "ready"}
              onPress={() => {
                setPhase("starting");
                setFacing(facing === "back" ? "front" : "back");
              }}
              className="size-[48px] items-center justify-center rounded-full bg-white/15 active:opacity-70 disabled:opacity-50"
            >
              <SymbolView name="camera.rotate" size={24} tintColor="white" />
            </Pressable>
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
