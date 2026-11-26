import { Button } from "../../../components/ui/Button";
import type { PullRequestReviewGuide } from "@t3tools/contracts";
import { stopFilePaths } from "@t3tools/client-runtime/review-guide-tour";
import { useGT, plural, part } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { ForwardChevron } from "../../../components/ui/ForwardChevron";
import { useInterfaceDirection } from "../../../i18n/direction";
import { PullRequestMarkdown } from "../PullRequestMarkdown";
import { Menu } from "../../../components/ui/Menu";

import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";

export function GuideOutline({
  guide,
  onOpen,
  onRewrite,
}: {
  readonly guide: PullRequestReviewGuide;
  readonly onOpen: (position: number) => void;
  readonly onRewrite?: () => void;
}) {
  const gt = useGT();
  const forwardArrow = useInterfaceDirection() === "rtl" ? "arrow.left" : "arrow.right";
  const { appearance, setCodeWordBreak } = useAppearancePreferences();
  const files = new Set(guide.stops.flatMap(stopFilePaths));
  return (
    <View>
      <View className="mb-5 flex-row items-center justify-between">
        <View className="flex-row items-baseline gap-2">
          <Text className="text-base font-t3-semibold">
            {gt`${plural(
              { count: guide.stops.length },
              {
                one: part`${{ count: guide.stops.length }} stop`,
                other: part`${{ count: guide.stops.length }} stops`,
              },
            )}`}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {gt`${plural(
              { count: files.size },
              {
                one: part`through ${{ count: files.size }} file`,
                other: part`through ${{ count: files.size }} files`,
              },
            )}`}
          </Text>
        </View>
        <Menu
          title={gt`Guide options`}
          actions={[
            {
              id: "word-wrap",
              title: gt`Word wrap`,
              image: "text.alignleft",
              state: appearance.codeWordBreak ? "on" : "off",
            },
            ...(onRewrite
              ? [{ id: "rewrite", title: gt`Rewrite guide`, image: "arrow.clockwise" }]
              : []),
          ]}
          onPressAction={({ nativeEvent }) =>
            nativeEvent.event === "word-wrap"
              ? setCodeWordBreak(!appearance.codeWordBreak)
              : onRewrite?.()
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Guide options`}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-grouped-card"
          >
            <SymbolView name="ellipsis" size={20} tintColorClassName="accent-icon-muted" />
          </Pressable>
        </Menu>
      </View>
      {guide.stops[0]?.summary ? (
        <View className="mb-6">
          <PullRequestMarkdown lineBreaks={false} markdown={guide.stops[0].summary} />
        </View>
      ) : null}
      {guide.stops.map((stop, position) => {
        const paths = stopFilePaths(stop);
        const firstPath = paths[0];
        const filename = firstPath?.split("/").at(-1);
        return (
          <Pressable
            key={`${guide.headSha}:${JSON.stringify(stop)}`}
            accessibilityRole="button"
            accessibilityLabel={gt`Stop ${{ position: position + 1 }}: ${{ title: stop.title }}`}
            onPress={() => onOpen(position)}
            className="flex-row gap-4 active:opacity-60"
          >
            <View className="w-8 items-center">
              <View className="h-8 w-8 items-center justify-center rounded-full border border-border bg-grouped-card">
                <Text className="text-sm font-t3-medium tabular-nums">{position + 1}</Text>
              </View>
              {position < guide.stops.length - 1 ? (
                <View className="min-h-5 w-px flex-1 bg-border-subtle" />
              ) : null}
            </View>
            <View className="min-w-0 flex-1 gap-2 pb-7 pt-0.5">
              <Text className="text-base leading-6 font-t3-medium">{stop.title}</Text>
              <View className="flex-row items-center gap-1.5">
                {stop.attention ? (
                  <SymbolView name="eye" size={14} tintColorClassName="accent-warning-foreground" />
                ) : null}
                <Text className="shrink text-xs text-foreground-muted" numberOfLines={1}>
                  {filename ?? gt({ context: "guide stop with no file" })`Context`}
                  {paths.length > 1 ? ` +${paths.length - 1}` : ""}
                </Text>
              </View>
            </View>
            <View className="pt-2">
              <ForwardChevron size={12} tintColorClassName="accent-icon-muted" />
            </View>
          </Pressable>
        );
      })}
      {guide.stops.length ? (
        <View className="self-end">
          <Button
            label={gt`Start tour`}
            tone="text"
            onPress={() => onOpen(0)}
            icon={forwardArrow}
          />
        </View>
      ) : null}
    </View>
  );
}
