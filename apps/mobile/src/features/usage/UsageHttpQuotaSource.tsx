import type { EnvironmentId, HttpQuotaAccount, UsageLimitSourceSnapshot } from "@t3tools/contracts";
import { remainingPercent, usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import { httpQuotaAccountNotice } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { ANDROID_SHAPE } from "../../lib/designTokens";
import { useUiLanguage, useUiTranslation } from "../../lib/useUiTranslation";
import { resetLabels } from "./UsageLimitsSection";
import { UsageQuotaLogin } from "./UsageQuotaLogin";
import { usageWindowDisplayLabel } from "./usageWindowDisplayLabel";

type HttpQuotaWindow = HttpQuotaAccount["windows"][number];

// Same thresholds as the native limit rows: color flags a low balance, the percent text states it.
function barColor(remaining: number): string {
  if (remaining <= 10) return "bg-red-500";
  if (remaining <= 30) return "bg-amber-500";
  return "bg-foreground";
}

function QuotaWindowRow({
  window,
  now,
  language,
  showUsed,
}: {
  readonly window: HttpQuotaWindow;
  readonly now: number;
  readonly language: string;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const reset = resetLabels(window, now, m);
  const quotaLabel = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining }}% left`;
  return (
    <View className="gap-1.5">
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">
          {usageWindowDisplayLabel(window, language)}
        </Text>
        <Text className="shrink-0 text-base font-t3-medium tabular-nums text-foreground">
          {quotaLabel}
        </Text>
      </View>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="h-2.5 overflow-hidden rounded-full bg-subtle"
      >
        {displayed > 0 ? (
          <View
            className={`h-full rounded-full ${barColor(remaining)}`}
            style={{ width: `${displayed}%` }}
          />
        ) : null}
      </View>
      {reset ? (
        <Text className="text-sm tabular-nums text-foreground-muted">{reset.full}</Text>
      ) : null}
    </View>
  );
}

export function UsageHttpQuotaSource({
  source,
  now,
  showUsed = false,
  onAccountPress,
}: {
  readonly source: UsageLimitSourceSnapshot & { readonly environmentId: EnvironmentId };
  readonly now: number;
  readonly showUsed?: boolean;
  readonly onAccountPress?: (accountId: string) => void;
}) {
  const language = useUiLanguage();
  const m = useMessages();
  const t = useUiTranslation();
  return (
    <View
      className={
        Platform.OS === "android"
          ? "gap-3 bg-grouped-card p-4"
          : "gap-3 rounded-[24px] bg-grouped-card p-4"
      }
      style={Platform.OS === "android" ? { borderRadius: ANDROID_SHAPE.large } : undefined}
    >
      <Text className="text-base font-t3-medium text-foreground">{source.label}</Text>
      {(source.quotaAccounts ?? []).map((account) => {
        const notice = httpQuotaAccountNotice(account, m);
        return (
          <View key={account.id} className="gap-2">
            <UsageQuotaLogin
              environmentId={source.environmentId}
              source={source}
              account={account}
              notice={notice}
              titleHint={t("Show account details")}
              {...(onAccountPress ? { onTitlePress: () => onAccountPress(account.id) } : {})}
            />
            {account.windows.map((window) => (
              <QuotaWindowRow
                key={window.id}
                window={window}
                now={now}
                language={language}
                showUsed={showUsed}
              />
            ))}
          </View>
        );
      })}
    </View>
  );
}
