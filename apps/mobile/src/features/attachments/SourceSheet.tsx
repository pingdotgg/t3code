import { buildSourceSheetLayout } from "@t3tools/client-runtime/attachment-picker";
import { useGT } from "gt-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ActionTile } from "./ActionTile";
import { CameraTile, FullCamera } from "./CameraStage";
import type { AttachmentSession } from "./useAttachmentSession";

const PADDING = 16;
const GAP = 8;

function SourceTile(props: {
  readonly testID: string;
  readonly label: string;
  readonly icon: AppSymbolName;
  readonly side: number;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      className="items-center justify-center gap-2 rounded-2xl bg-secondary active:opacity-75 disabled:opacity-50"
      style={{ width: props.side, height: props.side }}
    >
      <SymbolView
        name={props.icon}
        size={24}
        weight="medium"
        tintColorClassName="accent-foreground"
        type="monochrome"
      />
      <Text className="font-t3-medium text-xs text-foreground">{props.label}</Text>
    </Pressable>
  );
}

/** Android card-row attachment sheet: Camera, Scan/Files, Photos, plus Secret row when offered. */
export function SourceSheet(props: { readonly session: AttachmentSession }) {
  const { session } = props;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const [width, setWidth] = useState(() => Math.max(0, windowWidth - PADDING * 2));
  const { isBusy, notice, canScan } = session;
  const isCameraFull = session.mode.kind === "fullCamera";
  const showActionsTile = canScan || session.request.allowFiles;
  const layout = buildSourceSheetLayout({
    showActionsTile,
    showSecretTile: session.canAddSecret,
  });
  const tileCount = Math.max(1, layout.rowTiles.length);
  const side = Math.min(160, (width - GAP * (tileCount - 1)) / tileCount);

  return (
    <View
      testID="attachment-sheet"
      className="gap-3 bg-sheet px-4 pt-3"
      style={{ paddingBottom: Math.max(insets.bottom, PADDING) }}
    >
      <View className="flex-row items-center justify-between">
        <Pressable
          testID="attachment-close"
          accessibilityRole="button"
          accessibilityLabel={gt`Close`}
          onPress={session.close}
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
        <Text
          accessibilityRole="header"
          className="flex-1 text-center font-t3-semibold text-base text-foreground"
        >
          {gt({ context: "verb, sheet title for attaching photos and files" })`Attach`}
        </Text>
        <View style={styles.closeSpacer} />
      </View>

      <View
        className="flex-row"
        style={styles.row}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {width > 0
          ? layout.rowTiles.map((tile) => {
              if (tile === "camera") {
                return (
                  <View key="camera" style={styles.camera}>
                    <CameraTile
                      side={side}
                      session={session}
                      onExpand={isCameraFull ? null : session.openFullCamera}
                    />
                  </View>
                );
              }
              if (tile === "actions") {
                return (
                  <ActionTile
                    key="actions"
                    side={side}
                    canScan={canScan}
                    allowFiles={session.request.allowFiles}
                    disabled={isBusy}
                    rounded
                    onScan={session.scanDocument}
                    onFiles={session.chooseFiles}
                  />
                );
              }
              return (
                <SourceTile
                  key="photos"
                  testID="attachment-library"
                  label={gt({ context: "noun, button opening the system photo picker" })`Photos`}
                  icon="photo.on.rectangle.angled"
                  side={side}
                  disabled={isBusy}
                  onPress={session.openLibrary}
                />
              );
            })
          : null}
      </View>

      {layout.showSecretRow ? (
        <Pressable
          testID="attachment-secret"
          accessibilityRole="button"
          accessibilityLabel={gt`Add Secret`}
          disabled={isBusy}
          onPress={session.openSecret}
          className="min-h-[52px] flex-row items-center justify-center gap-2 rounded-2xl bg-secondary px-4 active:opacity-75 disabled:opacity-50"
        >
          <SymbolView
            name="lock"
            size={18}
            weight="medium"
            tintColorClassName="accent-foreground"
            type="monochrome"
          />
          <Text className="font-t3-medium text-sm text-foreground">
            {gt({ context: "noun, button opening the add secret sheet" })`Secret`}
          </Text>
        </Pressable>
      ) : null}

      {isBusy ? <ActivityIndicator /> : null}
      {notice ? (
        <Text accessibilityLiveRegion="polite" className="text-xs text-foreground-muted">
          {notice}
        </Text>
      ) : null}

      <Modal
        visible={isCameraFull}
        animationType="fade"
        statusBarTranslucent
        onRequestClose={session.closeFullCamera}
      >
        <FullCamera session={session} onBack={session.closeFullCamera} />
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  closeButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    marginLeft: -10,
  },
  closeSpacer: { width: 34 },
  row: { gap: GAP, minHeight: 100 },
  camera: { borderRadius: 16, overflow: "hidden" },
});
