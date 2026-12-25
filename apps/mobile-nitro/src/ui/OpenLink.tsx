import { Text, View } from "nitro-ui-renderer";

import { msg } from "gt-i18n";

import { useMessages } from "../i18n/messages.ts";
import { openUrl } from "../platform/native.ts";
import { Icon } from "./Icon.tsx";
import { Pressable } from "./Pressable.tsx";
import { useTheme } from "./theme.ts";
import { useTextRoles } from "./typography.ts";

function host(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url;
}

/** A tappable link that opens `url` in Safari; the label defaults to "Open on <host>". */
export function OpenLink(props: { readonly url: string; readonly label?: string }) {
  const theme = useTheme();
  const size = useTextRoles();
  const m = useMessages();
  return (
    <Pressable onPress={() => openUrl(props.url)}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text fontSize={size("footnote")} fontWeight="medium" color={theme.primary}>
          {props.label ?? m(msg`Open on ${{ host: host(props.url) }}`)}
        </Text>
        <Icon name="arrow.up.right" size={12} color={theme.primary} />
      </View>
    </Pressable>
  );
}
