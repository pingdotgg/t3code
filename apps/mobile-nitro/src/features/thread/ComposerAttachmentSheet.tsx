import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import {
  renderRoot,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  ViewController,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { useTextRoles } from "../../ui/typography.ts";

const TOP = 44;
// Material lays the handle above the content. UIKit draws it over the content.
const TOP_PADDING = Platform.OS === "android" ? TOP - 32 : TOP;
const TILE_HEIGHT = 108;
const ROW_GAP = 12;
const SECRET_HEIGHT = 52;
const BOTTOM = 20;

type Action = "camera" | "media" | "files" | "secret";
interface SheetTarget {
  readonly supportsFiles: boolean;
  readonly canAddSecret: boolean;
  readonly choose: (action: Action) => void;
}

const targetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;

export function openAttachmentSheet(input: {
  readonly supportsFiles: boolean;
  readonly canAddSecret: boolean;
  readonly onClose: (action: Action | null) => void;
}) {
  if (appAtomRegistry.get(targetAtom) !== null) return;
  const host = (native ??= new T3UIKit());
  // Undefined while open. Cancellation can clear a pending pick during native dismissal.
  let selection: Action | null | undefined;
  const target: SheetTarget = {
    supportsFiles: input.supportsFiles,
    canAddSecret: input.canAddSecret,
    choose(action) {
      if (selection !== undefined || appAtomRegistry.get(targetAtom) !== target) return;
      selection = action;
      host.dismissSheet();
    },
  };
  appAtomRegistry.set(targetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AttachmentSheet />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  host.dismiss();
  host.presentSheet(
    sheet,
    "",
    "",
    false,
    () => {},
    () => {
      if (appAtomRegistry.get(targetAtom) !== target) return;
      appAtomRegistry.set(targetAtom, null);
      input.onClose(selection ?? null);
    },
    undefined,
    TOP + TILE_HEIGHT + BOTTOM + (input.canAddSecret ? ROW_GAP + SECRET_HEIGHT : 0),
  );
  return () => {
    if (appAtomRegistry.get(targetAtom) !== target) return;
    if (selection === undefined) host.dismissSheet();
    selection = null;
  };
}

function AttachmentTile(props: {
  readonly icon: "camera" | "photo" | "folder";
  readonly label: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const size = useTextRoles();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flex: 1,
        minWidth: 0,
        minHeight: TILE_HEIGHT,
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 6,
        paddingTop: 20,
        paddingBottom: 14,
      }}
      style={{ background: colorWithAlpha(theme.foreground, 0.07), cornerRadius: 20 }}
    >
      <Icon name={props.icon} size={30} color={theme.icon} />
      <View layout={{ flexGrow: 1, justifyContent: "center", alignSelf: "stretch" }}>
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
          iosRenderer="label"
        >
          {props.label}
        </Text>
      </View>
    </Pressable>
  );
}

function AttachmentSheet() {
  const target = useAtomValue(targetAtom);
  return target === null ? null : <AttachmentActions {...target} />;
}

function AttachmentActions(props: SheetTarget) {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  const sides = useSafeArea("left", "right");
  const bottom = useListBottomPadding(BOTTOM);
  return (
    <ScrollView isNestedScrollingEnabled style={{ background: theme.screen }}>
      <ScrollViewContent
        layout={{
          alignSelf: "center",
          width: "100%",
          maxWidth: 520,
          paddingHorizontal: Math.max(sides.left, sides.right, 16),
          paddingTop: TOP_PADDING,
          paddingBottom: bottom,
          gap: ROW_GAP,
        }}
      >
        <View layout={{ flexDirection: "row", gap: 10 }}>
          <AttachmentTile
            icon="camera"
            label={m(props.supportsFiles ? msg("Take Photo or Video") : msg("Take Photo"))}
            onPress={() => props.choose("camera")}
          />
          <AttachmentTile
            icon="photo"
            label={m(msg("Photo Library"))}
            onPress={() => props.choose("media")}
          />
          {props.supportsFiles ? (
            <AttachmentTile
              icon="folder"
              label={m(msg("Choose Files"))}
              onPress={() => props.choose("files")}
            />
          ) : null}
        </View>
        {props.canAddSecret ? (
          <Pressable
            onPress={() => props.choose("secret")}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 16,
              minHeight: SECRET_HEIGHT,
              paddingHorizontal: 12,
              paddingVertical: 8,
            }}
            style={{ cornerRadius: 16 }}
          >
            <Icon name="lock" size={22} color={theme.icon} />
            <Text
              fontSize={size("body")}
              fontWeight="medium"
              color={theme.foreground}
              layout={{ flex: 1 }}
            >
              {m(msg("Add Secret"))}
            </Text>
          </Pressable>
        ) : null}
      </ScrollViewContent>
    </ScrollView>
  );
}
