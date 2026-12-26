import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { openStorePage, storeUpdateAtom } from "./storeUpdate.ts";

/** The store release to offer, or null once the user has closed its notice. */
export function useOfferedStoreUpdate(): string | null {
  const update = useAtomValue(storeUpdateAtom);
  const dismissed = useAtomValue(preferencesAtom, (prefs) => prefs.dismissedStoreUpdate);
  return update === dismissed ? null : update;
}

/** Sits where HostPressurePill does, at its collapsed height. */
export function StoreUpdatePill(props: { readonly update: string }) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("left", "right");
  const bottom = useFloatingBottom(12);
  return (
    <View
      layout={{
        position: "absolute",
        left: insets.left + 16,
        right: insets.right + 16,
        bottom,
        height: 44,
        flexDirection: "row",
        alignItems: "center",
        borderWidth: 1,
        overflow: "hidden",
      }}
      style={{ background: theme.cardAlt, borderColor: theme.border, cornerRadius: 22 }}
    >
      <Icon name="arrow.down.circle" size={16} marginLeft={14} color={theme.icon} />
      <Text
        fontSize={13}
        fontWeight="medium"
        color={theme.foreground}
        numberOfLines={1}
        layout={{ flex: 1, minWidth: 0, marginLeft: 8 }}
      >
        {m(msg("Update available"))}
      </Text>
      <Pressable
        onPress={openStorePage}
        layout={{ height: 44, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
      >
        <Text fontSize={13} fontWeight="medium" color={theme.primaryText}>
          {m(msg("Update"))}
        </Text>
      </Pressable>
      <Pressable
        onPress={() => void savePreferences({ dismissedStoreUpdate: props.update })}
        layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon name="xmark" size={12} color={theme.muted} />
      </Pressable>
    </View>
  );
}
