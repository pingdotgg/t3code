import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

export function PullRequestBodyToggle(props: {
  readonly expanded: boolean;
  readonly fadeColor: string;
  readonly accessibilityLabel?: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { expanded, fadeColor } = props;
  return (
    <>
      {!expanded ? (
        <View pointerEvents="none" className="absolute inset-x-0 bottom-0 h-20">
          <Svg width="100%" height="100%">
            <Defs>
              <LinearGradient id="body-fade" x1="0%" y1="0%" x2="0%" y2="100%">
                <Stop offset="0" stopColor={fadeColor} stopOpacity={0} />
                <Stop offset="1" stopColor={fadeColor} />
              </LinearGradient>
            </Defs>
            <Rect width="100%" height="100%" fill="url(#body-fade)" />
          </Svg>
        </View>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={props.accessibilityLabel}
        onPress={props.onPress}
        style={expanded ? undefined : { position: "absolute", bottom: 0 }}
        className="min-h-[44px] self-center justify-center active:opacity-70"
      >
        <View className="flex-row items-center gap-1.5 rounded-full border border-foreground/15 bg-grouped-card px-3 py-1">
          <SymbolView
            name={expanded ? "arrow.up" : "arrow.down"}
            size={12}
            tintColorClassName="accent-foreground"
          />
          <Text className="text-sm font-t3-medium text-foreground">
            {expanded ? gt("Show less") : gt("Show more")}
          </Text>
        </View>
      </Pressable>
    </>
  );
}
