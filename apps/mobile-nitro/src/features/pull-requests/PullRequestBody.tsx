import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useTextScale } from "../../ui/typography.ts";
import { ForgeMarkdown } from "../forge/ForgeMarkdown.tsx";

export function PullRequestBody(props: {
  readonly text: string;
  readonly collapsed: boolean;
  readonly fadeColor: string;
  readonly onToggle: () => void;
}) {
  const { collapsed } = props;
  return (
    <View>
      <View
        layout={
          collapsed
            ? { maxHeight: 240, overflow: "hidden" }
            : { maxHeight: undefined, overflow: "visible" }
        }
      >
        <ForgeMarkdown text={props.text} />
      </View>
      {collapsed ? (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 80 }}
          style={{
            background: {
              type: "linear-gradient",
              colors: [themeColorWithAlpha(props.fadeColor, 0), props.fadeColor],
              locations: [0, 1],
              start: { x: 0.5, y: 0 },
              end: { x: 0.5, y: 1 },
            },
          }}
        />
      ) : null}
      {collapsed ? <PullRequestBodyToggle expanded={false} onToggle={props.onToggle} /> : null}
    </View>
  );
}

export function PullRequestBodyToggle(props: {
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  const size = useTextScale();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        position: props.expanded ? "relative" : "absolute",
        bottom: 0,
        alignSelf: "center",
        justifyContent: "center",
        minHeight: 44,
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 4,
          paddingBottom: 4,
          borderWidth: 1,
        }}
        style={{
          background: theme.groupedCard,
          cornerRadius: 20,
          borderColor: themeColorWithAlpha(theme.foreground, 0.15),
        }}
      >
        <Icon
          name={props.expanded ? "arrow.up" : "arrow.down"}
          size={12}
          color={theme.foreground}
        />
        <Text fontSize={size(14)} fontWeight="medium" color={theme.foreground}>
          {props.expanded ? m(msg("Show less")) : m(msg("Show more"))}
        </Text>
      </View>
    </Pressable>
  );
}
