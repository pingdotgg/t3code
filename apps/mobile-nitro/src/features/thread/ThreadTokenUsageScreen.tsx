import { useAtomValue } from "@effect/atom-react";
import {
  presentThreadTokenUsage,
  type ThreadTokenUsageRow,
} from "@t3tools/client-runtime/state/thread-token-usage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { threadTokenUsageAtom } from "../../state/threadTokenUsage.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";

/** apps/mobile's ThreadTokenUsageSheet: tokens the thread and its subagents used, by model. */
export function ThreadTokenUsageScreen() {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { environmentId, threadId } = useRoute().params as DetailRoutes["ThreadTokenUsage"];
  const [usageAtom] = useState(() => threadTokenUsageAtom({ environmentId, input: { threadId } }));
  const result = useAtomValue(usageAtom);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const data = AsyncResult.getOrElse(result, () => null);
  const usage = data && presentThreadTokenUsage(data, providers ?? []);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Token usage")) }} />
      <ScrollPage gap={20} paddingHorizontal={20} paddingTop={12} paddingBottom={24}>
        {usage ? (
          <View
            key="total"
            layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}
          >
            <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
              {m(msg({ context: "token usage row label: all models" })`Tokens`)}
            </Text>
            <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
              {formatTokens(usage.totalTokens, locale)}
            </Text>
          </View>
        ) : (
          <Text
            key="status"
            fontSize={14}
            color={theme.muted}
            textAlign="center"
            numberOfLines={0}
            layout={{ paddingTop: 24 }}
          >
            {result._tag === "Failure"
              ? m(msg("Could not load token usage."))
              : data !== null
                ? m(msg("No tokens counted yet."))
                : m(msg("Loading…"))}
          </Text>
        )}
        {usage?.rows.map((row) => (
          <ModelRow key={row.model ?? ""} row={row} />
        ))}
      </ScrollPage>
    </View>
  );
}

function ModelRow({ row }: { readonly row: ThreadTokenUsageRow }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <View layout={{ gap: 6 }}>
      <View layout={{ flexDirection: "row", gap: 12 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
          {row.label ?? m(msg("Unknown model"))}
        </Text>
        <Text fontSize={16} color={theme.foreground}>
          {formatTokens(row.totalTokens, locale)}
        </Text>
      </View>
      <View
        layout={{ height: 4, flexDirection: "row" }}
        style={{ background: theme.subtle, cornerRadius: 2 }}
      >
        <View
          layout={{ width: `${row.percent}%`, height: 4 }}
          style={{ background: theme.primary, cornerRadius: 2 }}
        />
      </View>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", columnGap: 4 }}>
        {[
          m(msg`Input: ${{ tokens: row.inputTokens.toLocaleString(locale) }}`),
          ...(row.cachedInputTokens > 0
            ? [
                m(
                  msg({
                    context: "input tokens read from the cache",
                  })`Cached: ${{ tokens: row.cachedInputTokens.toLocaleString(locale) }}`,
                ),
              ]
            : []),
          m(msg`Output: ${{ tokens: row.outputTokens.toLocaleString(locale) }}`),
        ].map((count, index, counts) => (
          <Text key={count} fontSize={14} color={theme.muted} numberOfLines={0}>
            {index < counts.length - 1 ? `${count}\u00a0·` : count}
          </Text>
        ))}
      </View>
    </View>
  );
}
