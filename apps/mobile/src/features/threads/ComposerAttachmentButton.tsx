import type { MenuAction } from "@react-native-menu/menu";
import { msg, useGT, useMessages } from "gt-react-native";
import { Platform, Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ComposerAttachmentPopover } from "./ComposerAttachmentPopover";

const ATTACHMENT_MENU_ACTIONS: MenuAction[] = [
  { id: "photos", title: msg("Photos"), image: "photo" },
  { id: "files", title: msg("Files"), image: "doc" },
];
export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  /** The button sits at the bottom of the screen, so its menu opens upward. */
  readonly opensUpward?: boolean;
  readonly supportsFiles: boolean;
  readonly onPickMedia: () => Promise<void>;
  readonly onPickFiles: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const plus = (
    <SymbolView
      name="plus"
      size={Math.round((props.size === "large" ? 26 : 20) * scale)}
      weight="regular"
      tintColorClassName="accent-icon"
      type="monochrome"
    />
  );
  if (Platform.OS === "ios" && props.opensUpward && !props.disabled && props.supportsFiles) {
    return (
      <ComposerAttachmentPopover
        label={gt`Add attachment`}
        actions={[
          { id: "photos", title: gt`Photos`, icon: "photo", pick: props.onPickMedia },
          { id: "files", title: gt`Files`, icon: "doc", pick: props.onPickFiles },
        ]}
      >
        {plus}
      </ComposerAttachmentPopover>
    );
  }
  const button = (
    <Pressable
      accessibilityLabel={gt`Add attachment`}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
      onPress={props.supportsFiles ? undefined : () => void props.onPickMedia()}
    >
      {plus}
    </Pressable>
  );

  if (props.disabled || !props.supportsFiles) {
    return button;
  }

  return (
    <Menu
      accessible
      accessibilityLabel={gt`Add attachment`}
      accessibilityRole="button"
      actions={ATTACHMENT_MENU_ACTIONS.map((action) => ({ ...action, title: m(action.title) }))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "photos") {
          void props.onPickMedia();
        } else if (nativeEvent.event === "files") {
          void props.onPickFiles();
        }
      }}
    >
      {button}
    </Menu>
  );
}
