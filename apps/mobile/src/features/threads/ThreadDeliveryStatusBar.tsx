import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasAnyThreadDeliveryStatus } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";

export function ThreadDeliveryStatusBar(props: {
  readonly deliveryStatus: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
}) {
  const gt = useGT();
  const status = props.deliveryStatus;
  if (!hasAnyThreadDeliveryStatus(status)) return null;

  return (
    <View className="flex-row flex-wrap items-center gap-1.5 px-4 pb-2">
      {status.awaitingCommit ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-amber-500-a12-a16 px-2 py-0.5">
          <SymbolView
            name="git.commit"
            size={12}
            tintColorClassName="accent-adaptive-amber-700-300"
          />
          <Text className="text-xs font-t3-medium text-adaptive-amber-700-300">
            {gt({ context: "thread delivery status" })`Awaiting commit`}
          </Text>
        </View>
      ) : null}
      {status.awaitingPush ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-amber-500-a12-a16 px-2 py-0.5">
          <SymbolView
            name="arrow.up.circle"
            size={12}
            tintColorClassName="accent-adaptive-amber-700-300"
          />
          <Text className="text-xs font-t3-medium text-adaptive-amber-700-300">
            {gt({ context: "thread delivery status" })`Awaiting push`}
          </Text>
        </View>
      ) : null}
      {status.inReview ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-sky-500-a12-a16 px-2 py-0.5">
          <SymbolView name="eye" size={12} tintColorClassName="accent-adaptive-sky-600-400" />
          <Text className="text-xs font-t3-medium text-adaptive-sky-600-400">
            {gt({ context: "thread delivery status" })`In review`}
          </Text>
        </View>
      ) : null}
      {status.awaitingMerge ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-amber-500-a12-a16 px-2 py-0.5">
          <SymbolView
            name={PullRequestGlyph.merged}
            size={12}
            tintColorClassName="accent-adaptive-amber-700-300"
          />
          <Text className="text-xs font-t3-medium text-adaptive-amber-700-300">
            {gt({ context: "thread delivery status" })`Awaiting merge`}
          </Text>
        </View>
      ) : null}
      {status.merged ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-violet-500-a12-a16 px-2 py-0.5">
          <SymbolView
            name={PullRequestGlyph.merged}
            size={12}
            tintColorClassName="accent-adaptive-violet-600-400"
          />
          <Text className="text-xs font-t3-medium text-adaptive-violet-600-400">
            {gt({ context: "thread delivery status" })`Merged`}
          </Text>
        </View>
      ) : null}
      {status.deployed ? (
        <View className="flex-row items-center gap-1 rounded-md bg-adaptive-emerald-500-a12-a16 px-2 py-0.5">
          <SymbolView
            name="arrow.up.right.circle"
            size={12}
            tintColorClassName="accent-adaptive-emerald-600-400"
          />
          <Text className="text-xs font-t3-medium text-adaptive-emerald-600-400">
            {gt({ context: "thread delivery status" })`Deployed`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
