import type { MenuAction } from "@react-native-menu/menu";
import { useAtomValue } from "@effect/atom-react";
import { msg, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Platform, Pressable } from "react-native";

import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useComposerCamera } from "./ComposerCamera";
import {
  screenRecordingAtom,
  stopScreenRecording,
  supportsScreenRecording,
} from "../screen-recording/screenRecording";

const MEDIA_MENU_ACTIONS: MenuAction[] = [
  { id: "camera", title: msg("Take Photo"), image: "camera" },
  { id: "photos", title: msg("Photo Library"), image: "photo" },
];
const FILES_MENU_ACTION: MenuAction = { id: "files", title: msg("Choose Files"), image: "folder" };
const RECORD_SCREEN_MENU_ACTION: MenuAction = {
  id: "record-screen",
  title: msg("Record Screen"),
  image: "record.circle",
};

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  /** Thread composers only: records the screen into this draft. */
  readonly onRecordScreen?: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const screenRecording = useAtomValue(screenRecordingAtom);
  const label = props.children ? gt`Add image` : gt`Add attachment`;
  const button = props.children ?? (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
      disabled={props.disabled}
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

  const canRecordScreen =
    Platform.OS === "android" &&
    supportsScreenRecording &&
    props.supportsFiles === true &&
    props.onRecordScreen !== undefined;
  const actions = [
    ...MEDIA_MENU_ACTIONS,
    ...(props.supportsFiles && props.onPickFiles ? [FILES_MENU_ACTION] : []),
    ...(canRecordScreen ? [RECORD_SCREEN_MENU_ACTION] : []),
  ];

  if (props.onRecordScreen && screenRecording.recording) {
    return (
      <>
        {camera}
        {/* A red dot in the attach button's place: the red stop circle is "Stop agent". */}
        <Pressable
          accessibilityLabel={gt`Stop screen recording`}
          accessibilityRole="button"
          className="size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70"
          onPress={() => void stopScreenRecording()}
        >
          <SymbolView
            name="record.circle.fill"
            size={Math.round((props.size === "large" ? 26 : 20) * scale)}
            tintColorClassName="accent-danger-foreground"
            type="monochrome"
          />
        </Pressable>
      </>
    );
  }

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
            } else if (nativeEvent.event === "record-screen") {
              void props.onRecordScreen?.();
            }
          }}
        >
          {button}
        </Menu>
      )}
    </>
  );
}
