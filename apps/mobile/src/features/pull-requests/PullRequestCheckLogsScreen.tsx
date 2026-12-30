import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isFailingPullRequestCheck,
  pullRequestCheckCapabilities,
  pullRequestCheckLogText,
  resolveLivePullRequestCheck,
  selectPullRequestCheckLogEntry,
} from "@t3tools/client-runtime/pull-request-checks";
import {
  PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
  type PullRequestCheckStatus,
} from "@t3tools/contracts/pullRequest";
import {
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
} from "@t3tools/shared/terminalOutput";
import { useGT, useMessages } from "gt-react-native";
import { useMemo } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentServerConfig } from "../../state/entities";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { checkStatus } from "./pullRequestStatus";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { usePullRequestLiveChecks } from "./usePullRequestLiveChecks";
import { usePullRequestRerun } from "./usePullRequestRerun";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";

export type PullRequestCheckLogsParams = PullRequestParams & {
  readonly checkName: string;
  readonly checkStatus: PullRequestCheckStatus;
  readonly checkDescription?: string;
  readonly checkUrl?: string;
};

export function PullRequestCheckLogsScreen({
  route,
}: StaticScreenProps<PullRequestCheckLogsParams>) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const { themeAppearance } = useAppearancePreferences();
  const target = pullRequestTarget(route.params);
  const connected = usePullRequestConnected(route.params.environmentId);
  const serverCapabilities = useEnvironmentServerConfig(target.environmentId)?.environment
    .capabilities;
  const detailQuery = useEnvironmentQuery(composerPullRequests.detail(target));
  const pr = usePullRequestLiveChecks(route.params, detailQuery.data);
  const canRerunScope = useAtomValue(
    composerPullRequests.rerunChecks.permissionAtom(target.environmentId),
  );
  const routeFallbackCheck = {
    name: route.params.checkName,
    status: route.params.checkStatus,
    description: route.params.checkDescription ?? null,
    url: route.params.checkUrl ?? null,
  };
  const resolvedCheck = resolveLivePullRequestCheck(
    pr?.checks ?? null,
    { name: route.params.checkName, url: route.params.checkUrl ?? null },
    routeFallbackCheck,
  );
  const currentCheck = resolvedCheck.check;
  const superseded = resolvedCheck.kind === "superseded";
  const { canRerunChecks } = pullRequestCheckCapabilities({
    detail: pr,
    serverCapabilities,
    canRerunScope,
    connected,
  });
  const canRerun =
    canRerunChecks && resolvedCheck.kind === "live" && isFailingPullRequestCheck(currentCheck);

  const logsQuery = useEnvironmentQuery(
    composerPullRequests.checkLogs({
      ...target,
      input: {
        ...target.input,
        check: currentCheck.name,
        ...(currentCheck.url ? { url: currentCheck.url } : {}),
        tailLines: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
        cacheStatus: currentCheck.status,
      },
    }),
  );
  const invalidate = useAtomCommand(composerPullRequests.invalidate, { reportFailure: false });
  const { openRerun, rerun } = usePullRequestRerun(route.params);
  const rerunning = openRerun !== null;

  const entry = selectPullRequestCheckLogEntry(logsQuery.data?.checks, currentCheck);
  const externalUrl = entry?.url ?? currentCheck.url ?? null;
  const logText = entry?.log ?? "";
  const copyableText =
    terminalOutputPlainText(pullRequestCheckLogText(logText)) || (entry?.detail ?? "");
  const status = checkStatus(currentCheck, m);
  const spans = useMemo(
    () =>
      logText.length > 0
        ? terminalOutputSpans(pullRequestCheckLogText(logText), TERMINAL_PALETTES[themeAppearance])
        : [],
    [logText, themeAppearance],
  );

  const handleRefresh = () => {
    logsQuery.refresh();
    void invalidate({
      environmentId: target.environmentId,
      input: { reference: target.input },
    }).finally(() => detailQuery.refresh());
  };

  const headerActions: ReadonlyArray<AppBarAction> = [
    ...(copyableText.length > 0
      ? [
          {
            icon: "doc.on.doc" as const,
            accessibilityLabel: gt`Copy check logs`,
            onPress: () => {
              void tryCopyTextWithHaptic(copyableText, { target: "check logs" });
            },
          },
        ]
      : []),
    {
      icon: "arrow.clockwise" as const,
      accessibilityLabel: gt`Refresh check logs`,
      disabled: logsQuery.isPending,
      onPress: handleRefresh,
    },
  ];

  return (
    <FitSheet
      header={
        <SheetHeader
          title={currentCheck.name}
          subtitle={`#${route.params.number} · ${route.params.repository}`}
          onClose={() => navigation.goBack()}
          actions={headerActions}
        />
      }
      footer={
        canRerun || externalUrl ? (
          <View className="gap-2">
            {canRerun ? (
              <Button
                label={
                  rerunning ? gt`Re-running…` : gt({ context: "verb, re-run CI check" })`Re-run`
                }
                icon="arrow.clockwise"
                tone="primary"
                fullWidth
                loading={rerunning}
                onPress={() => void rerun(currentCheck)}
              />
            ) : null}
            {externalUrl ? (
              <Button
                label={gt`Open on provider`}
                icon="arrow.up.right"
                tone="secondary"
                fullWidth
                onPress={() => void tryOpenExternalUrl(externalUrl, "pull-request")}
              />
            ) : null}
          </View>
        ) : undefined
      }
      contentContainerClassName="gap-3 px-4 pt-3 pb-4"
    >
      <View className="flex-row items-center gap-2">
        <SymbolView name={status.icon} size={16} tintColorClassName={status.tint} />
        <Text className="text-xs font-t3-medium text-foreground">{status.label}</Text>
        {currentCheck.description ? (
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
            {currentCheck.description}
          </Text>
        ) : null}
      </View>

      {superseded ? (
        <View className="rounded-xl bg-grouped-card p-3">
          <Text className="text-xs leading-relaxed text-foreground-muted">
            {gt`This check is no longer in the latest run.`}
          </Text>
        </View>
      ) : null}

      {logsQuery.error && logsQuery.data !== null ? (
        <View className="rounded-xl bg-danger px-3 py-2.5">
          <Text className="text-xs font-t3-medium text-danger-foreground">
            {gt`Couldn't refresh check logs`}
          </Text>
          <Text className="mt-0.5 text-xs text-danger-foreground">{logsQuery.error}</Text>
        </View>
      ) : null}

      {logsQuery.isPending && logsQuery.data === null ? (
        <View className="items-center gap-2 py-8">
          <AppActivityIndicator />
          <Text className="text-xs text-foreground-muted">{gt`Loading check logs…`}</Text>
        </View>
      ) : logsQuery.error && logsQuery.data === null ? (
        <View className="gap-3">
          <EmptyState
            title={gt`Couldn't load check logs`}
            detail={logsQuery.error}
            variant="plain"
          />
          <Button label={gt`Retry`} fullWidth onPress={handleRefresh} />
        </View>
      ) : entry === null ? (
        <EmptyState
          title={gt`No check logs available`}
          detail={gt`No log output was returned for this check.`}
          variant="plain"
        />
      ) : entry.log === null ? (
        <View className="gap-3">
          {currentCheck.status === "pending" ? (
            <View className="rounded-xl bg-grouped-card p-3">
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {gt`Logs are not available yet while this job is still running. Open the check on the provider to follow live output.`}
              </Text>
            </View>
          ) : null}
          {entry.detail ? (
            <View className="rounded-xl bg-grouped-card p-3">
              <Text selectable className="font-mono text-2xs leading-normal text-foreground">
                {entry.detail}
              </Text>
            </View>
          ) : currentCheck.status !== "pending" ? (
            <Text className="text-xs text-foreground-muted">
              {gt`No log output was returned for this check.`}
            </Text>
          ) : null}
        </View>
      ) : (
        <View className="gap-2">
          {entry.truncated || entry.detail ? (
            <Text className="text-xs text-foreground-muted">
              {entry.detail ?? gt`Showing the end of the output.`}
            </Text>
          ) : null}
          <View className="rounded-xl bg-grouped-card p-3">
            <ScrollView horizontal showsHorizontalScrollIndicator>
              <Text selectable className="font-mono text-2xs leading-normal text-foreground">
                {spans.length === 0
                  ? gt`No output.`
                  : spans.map((span, index) =>
                      span.style === null ? (
                        span.text
                      ) : (
                        // Spans never reorder and are rebuilt on each log update.
                        // oxlint-disable-next-line react/no-array-index-key
                        <Text key={index} className="font-mono" style={span.style}>
                          {span.text}
                        </Text>
                      ),
                    )}
              </Text>
            </ScrollView>
          </View>
        </View>
      )}
    </FitSheet>
  );
}
