import Constants from "expo-constants";
import { Image } from "expo-image";
import { msg, T, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { L3_CODE_BRAND_MARK_SOURCE } from "./brandAssets";
import { L3Wordmark } from "./L3Wordmark";

const COMPACT_MARK = require("../../../../assets/prod/l3-black-web-favicon-32x32.png");

const appVariant = Constants.expoConfig?.extra?.appVariant;
const DEFAULT_STAGE_LABEL =
  appVariant === "development"
    ? msg({ context: "app release stage badge" })`Dev`
    : appVariant === "preview"
      ? msg({ context: "app release stage badge" })`Preview`
      : msg({ context: "app release stage badge" })`Beta`;

export function BrandMark(props: { readonly compact?: boolean; readonly stageLabel?: string }) {
  const m = useMessages();
  const compact = props.compact ?? false;
  const iconSize = compact ? 32 : 44;
  const stageLabel = props.stageLabel ?? m(DEFAULT_STAGE_LABEL);

  return (
    <View className="flex-row items-center gap-3">
      <Image
        source={compact ? COMPACT_MARK : L3_CODE_BRAND_MARK_SOURCE}
        accessibilityIgnoresInvertColors
        style={{
          width: iconSize,
          height: iconSize,
        }}
      />
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <L3Wordmark full height={15} />
          <View className="rounded-full bg-subtle px-2 py-1">
            <Text className="text-3xs font-l3-bold tracking-[1.1px] uppercase text-foreground-muted">
              {stageLabel}
            </Text>
          </View>
        </View>
        {!compact ? (
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Mobile control surface for your live coding environments</T>
          </Text>
        ) : null}
      </View>
    </View>
  );
}
