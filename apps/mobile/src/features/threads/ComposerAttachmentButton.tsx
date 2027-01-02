import type { MenuAction } from "@react-native-menu/menu";
import { shouldOpenAttachmentDirectly } from "@t3tools/client-runtime/attachment-picker";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { msg, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import type { ComposerMediaSource } from "../../lib/composerImages";
import {
  isAttachmentSheetAvailable,
  openAttachmentSheet,
  subscribeAttachmentSheet,
  waitForAttachmentSheetDismissed,
} from "../attachments/attachmentSheetStore";
import { useComposerCamera } from "./ComposerCamera";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };
const SECRET_MENU_ACTION: MenuAction = { id: "secret", title: msg("Add Secret"), image: "lock" };

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly maxVideoBytes?: number | undefined;
  /** Prefer native menu over root modal sheet when already inside a modal route (e.g. iOS formSheet). */
  readonly preferMenu?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const attachmentSheetAvailable = useSyncExternalStore(
    subscribeAttachmentSheet,
    isAttachmentSheetAvailable,
    () => false,
  );
  const directOpen = shouldOpenAttachmentDirectly({
    attachmentSheetAvailable: attachmentSheetAvailable && !props.preferMenu,
    hasAnySource: true,
  });

  const handleOpenSheet = () => {
    if (props.disabled) return;
    void KeyboardController.dismiss();
    const allowFiles = Boolean(props.supportsFiles && props.onPickFiles);
    void openAttachmentSheet({
      multiple: true,
      maxFiles: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      allowFiles,
      allowVideos: Boolean(props.supportsFiles),
      allowSecret: Boolean(props.onAddSecret),
      maxVideoBytes: props.maxVideoBytes,
    }).then(async (result) => {
      if (result.items.length > 0) {
        await props.onPickMedia({ sheetItems: result.items });
      }
      if (result.openVideoRecorderAfterDismiss) {
        await waitForAttachmentSheetDismissed();
        await props.onPickMedia({ captureMedia });
      } else if (result.openSecretAfterDismiss && props.onAddSecret) {
        await waitForAttachmentSheetDismissed();
        props.onAddSecret();
      }
    });
  };

  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
      onPress={directOpen ? handleOpenSheet : undefined}
    >
      <SymbolView
        name="plus"
        size={Math.round((props.size === "large" ? 26 : 20) * scale)}
        weight="regular"
        tintColorClassName="accent-icon"
        type="monochrome"
      />
    </Pressable>
  );

  if (directOpen && !props.disabled) {
    return (
      <>
        {camera}
        {props.children ? (
          <Pressable
            accessibilityLabel={label}
            accessibilityRole="button"
            onPress={handleOpenSheet}
          >
            <View pointerEvents="none">{props.children}</View>
          </Pressable>
        ) : (
          button
        )}
      </>
    );
  }

  const actions = [
    ...MEDIA_MENU_ACTIONS,
    ...(props.supportsFiles && props.onPickFiles ? [FILES_MENU_ACTION] : []),
    ...(props.onAddSecret ? [SECRET_MENU_ACTION] : []),
  ];

  return (
    <>
      {camera}
      {props.disabled ? (
        button
      ) : (
        <Menu
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          actions={actions.map((action) => ({
            ...action,
            title: m(
              action.id === "camera" && props.supportsFiles
                ? msg("Take Photo or Video")
                : action.title,
            ),
          }))}
          onPressAction={({ nativeEvent }) => {
            if (nativeEvent.event === "camera") {
              void props.onPickMedia({ captureMedia });
            } else if (nativeEvent.event === "photos") {
              void props.onPickMedia("library");
            } else if (nativeEvent.event === "files") {
              void props.onPickFiles?.();
            } else if (nativeEvent.event === "secret") {
              props.onAddSecret?.();
            }
          }}
        >
          {button}
        </Menu>
      )}
    </>
  );
}
