import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FormSheet } from "react-native-screens";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import type { ComposerMediaSource } from "../../lib/composerImages";
import { useComposerCamera } from "./ComposerCamera";

type AttachmentAction = "camera" | "photos" | "files" | "secret" | "dismiss";

function AttachmentTile(props: {
  readonly icon: "camera" | "photo" | "folder";
  readonly label: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className="min-h-[108px] min-w-0 flex-1 items-center gap-2 rounded-[20px] bg-foreground/[0.07] px-1.5 pt-5 pb-3.5 active:bg-foreground/[0.14]"
    >
      <SymbolView name={props.icon} size={30} tintColorClassName="accent-icon" type="monochrome" />
      <View className="grow justify-center self-stretch">
        <Text className="text-center font-t3-medium text-sm">{props.label}</Text>
      </View>
    </Pressable>
  );
}

function AttachmentSheet(props: {
  readonly disabled: boolean;
  readonly allowVideo: boolean;
  readonly showFiles: boolean;
  readonly showSecret: boolean;
  readonly onClose: (action: AttachmentAction) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const surface = useResolveClassNames("bg-sheet-solid");
  const [selection, setSelection] = useState<AttachmentAction | null>(null);
  const choose = (action: AttachmentAction) => setSelection((current) => current ?? action);
  return (
    <FormSheet
      isOpen={!props.disabled && selection === null}
      detents="fitToContents"
      preferredCornerRadius={28}
      prefersGrabberVisible
      prefersHorizontalBars
      nativeContainerStyle={surface}
      onNativeDismiss={() => props.onClose("dismiss")}
      onDismiss={() => props.onClose(selection ?? "dismiss")}
    >
      <ScrollView
        accessibilityViewIsModal
        onAccessibilityEscape={() => choose("dismiss")}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        className="grow-0"
        style={{ maxHeight: height - insets.top - insets.bottom - 64 }}
        contentContainerClassName="w-full max-w-[520px] self-center gap-3 pt-8 pb-5 android:pt-0"
        contentContainerStyle={{ paddingHorizontal: Math.max(insets.left, insets.right, 16) }}
      >
        <View className="flex-row gap-2.5">
          <AttachmentTile
            icon="camera"
            label={props.allowVideo ? gt`Take Photo or Video` : gt`Take Photo`}
            onPress={() => choose("camera")}
          />
          <AttachmentTile icon="photo" label={gt`Photo Library`} onPress={() => choose("photos")} />
          {props.showFiles ? (
            <AttachmentTile
              icon="folder"
              label={gt`Choose Files`}
              onPress={() => choose("files")}
            />
          ) : null}
        </View>
        {props.showSecret ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => choose("secret")}
            className="min-h-[52px] flex-row items-center gap-4 rounded-2xl px-3 py-2 active:bg-foreground/[0.07]"
          >
            <SymbolView name="lock" size={22} tintColorClassName="accent-icon" type="monochrome" />
            <Text className="flex-1 font-t3-medium text-base">{gt`Add Secret`}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </FormSheet>
  );
}

export function ComposerAttachmentButton(props: {
  readonly disabled?: boolean;
  readonly size?: "regular" | "large";
  readonly supportsFiles?: boolean;
  readonly children?: ReactNode;
  readonly onPickMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickFiles?: () => Promise<void>;
  /** Present when the environment can keep a key out of chat. */
  readonly onAddSecret?: () => void;
}) {
  const gt = useGT();
  const { scale } = useAndroidControlSizing();
  const { camera, captureMedia } = useComposerCamera();
  const [open, setOpen] = useState(false);
  const closed = (action: AttachmentAction) => {
    setOpen(false);
    if (props.disabled) return;
    if (action === "camera") void props.onPickMedia({ captureMedia });
    else if (action === "photos") void props.onPickMedia("library");
    else if (action === "files" && props.supportsFiles) void props.onPickFiles?.();
    else if (action === "secret") props.onAddSecret?.();
  };

  return (
    <>
      {camera}
      <Pressable
        accessibilityLabel={props.children ? gt`Add image` : gt`Add attachment`}
        accessibilityRole="button"
        accessibilityState={{ disabled: props.disabled, expanded: open }}
        className={
          props.children
            ? "shrink-0 active:opacity-70"
            : "size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70 disabled:opacity-50"
        }
        disabled={props.disabled}
        onPress={() => {
          void KeyboardController.dismiss();
          setOpen(true);
        }}
      >
        {props.children ? (
          <View
            pointerEvents="none"
            importantForAccessibility="no-hide-descendants"
            accessibilityElementsHidden
          >
            {props.children}
          </View>
        ) : (
          <SymbolView
            name="plus"
            size={Math.round((props.size === "large" ? 26 : 20) * scale)}
            weight="regular"
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        )}
      </Pressable>
      {open ? (
        <AttachmentSheet
          disabled={props.disabled === true}
          allowVideo={props.supportsFiles === true}
          showFiles={props.supportsFiles === true && props.onPickFiles !== undefined}
          showSecret={props.onAddSecret !== undefined}
          onClose={closed}
        />
      ) : null}
    </>
  );
}
