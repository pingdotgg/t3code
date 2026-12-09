import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
  type PullRequestCheckStatus,
} from "@t3tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useMemo, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppBarAction } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { m as mNow } from "../../i18n/messages";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentServerConfig } from "../../state/entities";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { checkStatus, isFailingCheck } from "./pullRequestStatus";
import { usePullRequestConnected } from "./usePullRequestConnected";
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
  const pr = useEnvironmentQuery(composerPullRequests.detail(target)).data;
  const connected = usePullRequestConnected(route.params.environmentId);
  const serverCapabilities = useEnvironmentServerConfig(target.environmentId)?.environment
    .capabilities;
  const canRerunScope = useAtomValue(
    composerPullRequests.rerunChecks.permissionAtom(target.environmentId),
  );
  const currentCheck = {
    name: route.params.checkName,
    status: route.params.checkStatus,
    description: route.params.checkDescription ?? null,
    url: route.params.checkUrl ?? null,
  };
  const canRerun =
    connected &&
    canRerunScope &&
    (serverCapabilities === undefined || serverCapabilities.pullRequestRerunChecks === true) &&
    pr?.state === "open" &&
    pr.capabilities.rerunChecks === true &&
    pr.viewerPermissions.rerunChecks !== false &&
    isFailingCheck(currentCheck);

  const logsQuery = useEnvironmentQuery(
    composerPullRequests.checkLogs({
      ...target,
      input: {
        ...target.input,
        check: route.params.checkName,
        ...(route.params.checkUrl ? { url: route.params.checkUrl } : {}),
        tailLines: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
      },
    }),
  );
  const rerunChecks = useAtomCommand(composerPullRequests.rerunChecks, { reportFailure: false });
  const [rerunning, setRerunning] = useState(false);

  const entry =
    logsQuery.data?.checks.find(
      (item) => route.params.checkUrl !== undefined && item.url === route.params.checkUrl,
    ) ??
    logsQuery.data?.checks[0] ??
    null;
  const externalUrl = entry?.url ?? route.params.checkUrl ?? null;
  const logText = entry?.log ?? "";
  const copyableText = entry?.log ?? entry?.detail ?? "";
  const status = checkStatus(
    {
      name: route.params.checkName,
      status: route.params.checkStatus,
      description: route.params.checkDescription ?? null,
      url: externalUrl,
    },
    m,
  );
  const spans = useMemo(
    () =>
      logText.length > 0 ? terminalOutputSpans(logText, TERMINAL_PALETTES[themeAppearance]) : [],
    [logText, themeAppearance],
  );

  const handleRerun = async () => {
    if (rerunning) return;
    setRerunning(true);
    const result = await rerunChecks({
      ...target,
      input: {
        ...target.input,
        check: route.params.checkName,
        ...(route.params.checkUrl ? { url: route.params.checkUrl } : {}),
      },
    });
    setRerunning(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Couldn't re-run check`,
        cause instanceof Error
          ? (errorDisplayMessage(cause, mNow) ?? cause.message)
          : gt`The provider refused the re-run request.`,
      );
      return;
    }
    const outcome = result.value.checks[0];
    if (outcome && !outcome.rerun) {
      Dialog.alert(
        gt`Couldn't re-run check`,
        outcome.detail ?? gt`This check cannot be re-run from here.`,
      );
      return;
    }
    Dialog.alert(
      gt`Re-running check`,
      gt`${{ name: route.params.checkName }} was queued to re-run.`,
    );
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
      onPress: logsQuery.refresh,
    },
  ];

  return (
    <FitSheet
      header={
        <SheetHeader
          title={route.params.checkName}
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
                onPress={() => void handleRerun()}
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
        {route.params.checkDescription ? (
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
            {route.params.checkDescription}
          </Text>
        ) : null}
      </View>

      {logsQuery.isPending && logsQuery.data === null ? (
        <View className="items-center gap-2 py-8">
          <AppActivityIndicator />
          <Text className="text-xs text-foreground-muted">
            <T>Loading check logs…</T>
          </Text>
        </View>
      ) : logsQuery.error && logsQuery.data === null ? (
        <View className="gap-3">
          <EmptyState
            title={gt`Couldn't load check logs`}
            detail={logsQuery.error}
            variant="plain"
          />
          <Button label={gt`Retry`} fullWidth onPress={logsQuery.refresh} />
        </View>
      ) : entry === null ? (
        <EmptyState
          title={gt`No check logs available`}
          detail={gt`No log output was returned for this check.`}
          variant="plain"
        />
      ) : entry.log === null ? (
        <View className="gap-3">
          {route.params.checkStatus === "pending" ? (
            <View className="rounded-xl bg-grouped-card p-3">
              <Text className="text-xs leading-relaxed text-foreground-muted">
                <T>
                  Logs are not available yet while this job is still running. Open the check on the
                  provider to follow live output.
                </T>
              </Text>
            </View>
          ) : null}
          {entry.detail ? (
            <View className="rounded-xl bg-grouped-card p-3">
              <Text selectable className="font-mono text-2xs leading-normal text-foreground">
                {entry.detail}
              </Text>
            </View>
          ) : route.params.checkStatus !== "pending" ? (
            <Text className="text-xs text-foreground-muted">
              <T>No log output was returned for this check.</T>
            </Text>
          ) : null}
        </View>
      ) : (
        <View className="gap-2">
          {entry.truncated || entry.detail ? (
            <Text className="text-xs text-foreground-muted">
              {entry.detail ? (
                entry.detail
              ) : (
                <T>
                  Showing the last <Var>{PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES}</Var> lines of
                  output.
                </T>
              )}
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
                        <Text key={index} style={span.style}>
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
