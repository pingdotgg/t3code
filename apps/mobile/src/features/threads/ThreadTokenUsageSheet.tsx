import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  presentThreadTokenUsage,
  type ThreadTokenUsageRow,
} from "@t3tools/client-runtime/state/thread-token-usage";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { useGT } from "gt-react-native";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadTokenUsageAtom } from "../../state/thread-token-usage";

export function ThreadTokenUsageSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>) {
  const navigation = useNavigation();
  const gt = useGT();
  const locale = useFormattingLocale();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const query = useEnvironmentQuery(threadTokenUsageAtom({ environmentId, input: { threadId } }));
  const usage = query.data && presentThreadTokenUsage(query.data, providers ?? []);
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Token usage`} onClose={() => navigation.goBack()} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 px-5 pt-3"
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
        >
          {usage ? (
            <>
              <View accessible className="flex-row items-baseline justify-between gap-3">
                <Text className="text-base font-t3-medium text-foreground">
                  {gt({ context: "token usage row label: all models" })`Tokens`}
                </Text>
                <Text className="text-base font-t3-medium tabular-nums text-foreground">
                  {formatTokens(usage.totalTokens, locale)}
                </Text>
              </View>
              {usage.rows.map((row) => (
                <ModelRow key={row.model ?? ""} row={row} />
              ))}
            </>
          ) : (
            <Text className="pt-6 text-center text-sm text-foreground-muted">
              {query.error !== null
                ? gt`Could not load token usage.`
                : query.data !== null
                  ? gt`No tokens counted yet.`
                  : gt`Loading…`}
            </Text>
          )}
        </ScrollView>
      </ScreenContent>
    </View>
  );
}

function ModelRow({ row }: { readonly row: ThreadTokenUsageRow }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  return (
    <View accessible className="gap-1.5">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="min-w-0 flex-1 text-base text-foreground">
          {row.label ?? gt`Unknown model`}
        </Text>
        <Text className="text-base tabular-nums text-foreground">
          {formatTokens(row.totalTokens, locale)}
        </Text>
      </View>
      <View className="h-1 overflow-hidden rounded-full bg-subtle">
        <View className="h-full rounded-full bg-primary" style={{ width: `${row.percent}%` }} />
      </View>
      <View className="flex-row flex-wrap gap-x-1">
        {[
          gt`Input: ${{ tokens: row.inputTokens.toLocaleString(locale) }}`,
          ...(row.cachedInputTokens > 0
            ? [
                gt({
                  context: "input tokens read from the cache",
                })`Cached: ${{ tokens: row.cachedInputTokens.toLocaleString(locale) }}`,
              ]
            : []),
          gt`Output: ${{ tokens: row.outputTokens.toLocaleString(locale) }}`,
        ].map((count, index, counts) => (
          <Text key={count} className="text-sm tabular-nums text-foreground-muted">
            {index < counts.length - 1 ? `${count}\u00a0·` : count}
          </Text>
        ))}
      </View>
    </View>
  );
}
