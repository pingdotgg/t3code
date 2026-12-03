import { useGT } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNewTaskFlow } from "../../features/threads/new-task-flow-provider";

export function ClassicThreadToggle() {
  const gt = useGT();
  const flow = useNewTaskFlow();
  const classic = flow.classicThread === true;
  const label = gt`Classic thread`;

  return (
    <View
      collapsable={false}
      className={
        Platform.OS === "android"
          ? "overflow-hidden rounded-[28px] bg-grouped-card"
          : "overflow-hidden rounded-[24px] bg-grouped-card"
      }
    >
      <Pressable
        accessibilityLabel={label}
        accessibilityRole="switch"
        accessibilityState={{ checked: classic }}
        className="flex-row items-center gap-3 bg-grouped-card px-4 py-3.5 active:opacity-65"
        onPress={() => flow.setClassicThread?.(!classic)}
        testID="classic-thread-toggle"
      >
        <Text className="min-w-0 flex-1 text-base font-t3-medium leading-snug text-foreground">
          {label}
        </Text>
        {classic ? (
          <SymbolView
            name="checkmark"
            size={16}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        ) : null}
      </Pressable>
    </View>
  );
}

export function ClassicThreadHint() {
  const gt = useGT();
  const flow = useNewTaskFlow();
  if (flow.classicThread !== true) return null;
  return (
    <Text
      className="shrink-0 px-1 text-center text-xs text-foreground-muted"
      numberOfLines={1}
      testID="classic-thread-hint"
    >
      {gt`Classic`}
    </Text>
  );
}
