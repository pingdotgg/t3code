import type { IssueCommentAudience } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";

export function IssueCommentAudienceMenu(props: {
  readonly audience: IssueCommentAudience;
  readonly onSelect: (audience: IssueCommentAudience) => void;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const group = m(msg`Comment audience`);
  const internal = m(msg`Internal note`);
  const publicReply = m(msg`Reply to customer`);
  const label = props.audience === "internal" ? internal : publicReply;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 1,
        minWidth: 0,
        minHeight: 44,
        gap: 6,
        paddingLeft: 14,
        paddingRight: 10,
      }}
    >
      <Text fontSize={13} fontWeight="medium" color={theme.muted} numberOfLines={1}>
        {label}
      </Text>
      <Icon name="chevron.down" size={11} color={theme.iconMuted} />
      <MenuOverlay
        accessibilityTitle={m(msg`${{ group }}, ${{ label }}`)}
        items={[
          {
            id: "internal",
            title: internal,
            group,
            on: props.audience === "internal",
            disabled: props.disabled,
          },
          {
            id: "public",
            title: publicReply,
            group,
            on: props.audience === "public",
            disabled: props.disabled,
          },
        ]}
        onSelect={(id) => {
          if (!props.disabled && (id === "internal" || id === "public")) props.onSelect(id);
        }}
      />
    </View>
  );
}
