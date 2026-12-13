import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };

export function ComposerAttachmentTrigger(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onTakePhoto: () => Promise<import("expo-image-picker").ImagePickerResult | null>;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale, buttonSize } = useAndroidControlSizing();
  const androidButtonStyle =
    Platform.OS === "android" ? { width: buttonSize, height: buttonSize } : undefined;
  const icon = (
    <SymbolView
      name="plus"
      size={Math.round((props.size === "large" ? 26 : 20) * scale)}
      weight="regular"
      tintColorClassName="accent-icon"
      type="monochrome"
    />
  );
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      style={androidButtonStyle}
      disabled={props.disabled}
      onPress={undefined}
    >
      {icon}
    </Pressable>
  );

  const actions =
    props.supportsFiles && props.onPickFiles
      ? [...MEDIA_MENU_ACTIONS, FILES_MENU_ACTION]
      : MEDIA_MENU_ACTIONS;

  if (props.disabled) {
    return button;
  }

  return (
    <Menu
      accessible
      accessibilityLabel={label}
      accessibilityRole="button"
      className={
        Platform.OS === "android" && !props.children ? "rounded-full active:opacity-70" : undefined
      }
      actions={actions.map((action) => ({ ...action, title: m(action.title) }))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "camera") {
          void props.onPickMedia({ takePhoto: props.onTakePhoto });
        } else if (nativeEvent.event === "photos") {
          void props.onPickMedia("library");
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles?.();
        }
      }}
    >
      {Platform.OS === "android" && !props.children ? (
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          className="shrink-0 items-center justify-center rounded-full"
          style={androidButtonStyle}
        >
          {icon}
        </View>
      ) : (
        button
      )}
    </Menu>
  );
}
