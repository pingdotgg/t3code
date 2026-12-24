import { mSource, msg } from "gt-react-native";
import type { HeaderBarButtonMailSearchToolbarItem } from "react-native-screens";

import type { MessageResolver } from "../../i18n/messages";

import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";

export const NATIVE_MAIL_SEARCH_TOOLBAR_SUPPORTED = NATIVE_LIQUID_GLASS_SUPPORTED;

export const NATIVE_MAIL_SEARCH_TOOLBAR_CONTENT_INSET = 56;

type NativeMailSearchToolbarInput = Omit<
  HeaderBarButtonMailSearchToolbarItem,
  "type" | "useFallbackSearchField"
>;

export function createNativeMailSearchToolbarItem(
  input: NativeMailSearchToolbarInput,
  resolve: MessageResolver = mSource,
): HeaderBarButtonMailSearchToolbarItem {
  return {
    placeholder: resolve(msg("Search")),
    ...input,
    type: "mailSearchToolbar",
    useFallbackSearchField: true,
  };
}
