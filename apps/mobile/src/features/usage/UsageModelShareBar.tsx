import type { UsageProviderKind } from "@t3tools/contracts";
import { formatPercent } from "@t3tools/shared/usageFormat";
import type { usageModelShares } from "@t3tools/shared/usageMerge";
import { View } from "react-native";
import Svg, { Defs, Path, Pattern, Rect } from "react-native-svg";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { PROVIDER_LABEL, useProviderColors, useUsageMixColors } from "./usageProviders";

export interface ModelShareRow {
  readonly key: string;
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly value: number;
}
export type ModelShareGroups = ReturnType<typeof usageModelShares<ModelShareRow>>;

/** Smaller models of a provider take fainter tones of its colour over the card. */
export function modelShareColor(color: string, shade: number) {
  return shade >= 100
    ? color
    : color +
        Math.round(shade * 2.55)
          .toString(16)
          .padStart(2, "0");
}

/** Overview only; the model rows below carry every figure. Phones are too narrow for labels under each group. */
export function UsageModelShareBar(props: {
  readonly groups: ModelShareGroups;
  readonly unattributed: number;
}) {
  const colors = useProviderColors();
  const stripe = useUsageMixColors().input;
  const locale = useFormattingLocale();
  const total = props.groups.reduce((sum, group) => sum + group.value, props.unattributed);
  if (total <= 0) return null;
  return (
    <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <View className="h-2.5 flex-row gap-1.5 overflow-hidden rounded-full">
        {props.groups.map((group) => (
          <View
            key={group.provider}
            className="h-full flex-row gap-0.5"
            style={{ flex: group.value }}
          >
            {group.models.map((model) => (
              <View
                key={model.key}
                className="h-full rounded-sm"
                style={{
                  flex: model.value,
                  minWidth: 2,
                  backgroundColor: modelShareColor(colors[group.provider], model.shade),
                }}
              />
            ))}
          </View>
        ))}
        {props.unattributed > 0 ? (
          <View className="h-full overflow-hidden rounded-sm" style={{ flex: props.unattributed }}>
            <Svg width="100%" height="100%">
              <Defs>
                <Pattern id="hatch" width={4} height={4} patternUnits="userSpaceOnUse">
                  <Path d="M-1,1 l2,-2 M0,4 l4,-4 M3,5 l2,-2" stroke={stripe} strokeWidth={1.5} />
                </Pattern>
              </Defs>
              <Rect width="100%" height="100%" fill="url(#hatch)" />
            </Svg>
          </View>
        ) : null}
      </View>
      <View className="mt-2 flex-row flex-wrap items-center gap-x-4 gap-y-1">
        {props.groups.map((group) => (
          <View key={group.provider} className="flex-row items-center gap-1.5">
            <View
              className="size-2 rounded-full"
              style={{ backgroundColor: colors[group.provider] }}
            />
            <Text className="text-xs text-foreground-muted">{PROVIDER_LABEL[group.provider]}</Text>
            <Text className="text-xs font-t3-medium tabular-nums text-foreground">
              {formatPercent(group.value / total, undefined, locale)}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
