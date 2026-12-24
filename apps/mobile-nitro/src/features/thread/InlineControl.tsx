import { Text } from "nitro-ui-renderer";

import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** apps/mobile's ComposerInlineControl: a quiet icon-and-label control above the draft. */
export function InlineControl(props: {
  readonly icon: string | React.ReactNode;
  readonly label: string;
  readonly onPress?: () => void;
  readonly chevron?: boolean;
  readonly suffix?: React.ReactNode;
}) {
  const theme = useTheme();
  const enabled = props.onPress !== undefined;
  return (
    <Pressable
      onPress={() => props.onPress?.()}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        height: 44,
        paddingLeft: 8,
        paddingRight: 8,
        flexShrink: 1,
      }}
      style={{ opacity: enabled ? 1 : 0.45 }}
    >
      {typeof props.icon === "string" ? (
        <Icon name={props.icon} size={16} color={theme.iconMuted} />
      ) : (
        props.icon
      )}
      <Text
        fontSize={14}
        fontWeight="medium"
        color={theme.muted}
        numberOfLines={1}
        iosRenderer="label"
        ellipsizeMode="tail"
        layout={{ flexShrink: 1 }}
      >
        {props.label}
      </Text>
      {props.chevron ? <Icon name="chevron.right" size={11} color={theme.iconMuted} /> : null}
      {props.suffix}
    </Pressable>
  );
}
