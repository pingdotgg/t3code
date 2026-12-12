import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isFailingPullRequestCheck,
  pullRequestCheckCapabilities,
  pullRequestCheckLogText,
  resolveLivePullRequestCheck,
  resolvePullRequestDetailChecks,
  selectPullRequestCheckLogEntry,
} from "@t3tools/client-runtime/pull-request-checks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
  type PullRequestCheckStatus,
} from "@t3tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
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
import { checkStatus } from "./pullRequestStatus";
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
  const connected = usePullRequestConnected(route.params.environmentId);
  const serverCapabilities = useEnvironmentServerConfig(target.environmentId)?.environment
    .capabilities;
  const supportsChecks = serverCapabilities?.pullRequestChecks === true;
  const detailQuery = useEnvironmentQuery(composerPullRequests.detail(target));
  const checksQuery = useEnvironmentQuery(
    supportsChecks && detailQuery.data !== null ? composerPullRequests.checks(target) : null,
  );
  const pr = resolvePullRequestDetailChecks(detailQuery.data, checksQuery.data, true);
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
      },
    }),
  );
  const rerunChecks = useAtomCommand(composerPullRequests.rerunChecks, { reportFailure: false });
  const invalidate = useAtomCommand(composerPullRequests.invalidate, { reportFailure: false });
  const [rerunning, setRerunning] = useState(false);
  const rerunningRef = useRef(false);

  const entry = selectPullRequestCheckLogEntry(logsQuery.data?.checks, currentCheck);
  const externalUrl = entry?.url ?? currentCheck.url ?? null;
  const logText = entry?.log ?? "";
  const copyableText = entry?.log ?? entry?.detail ?? "";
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
    if (supportsChecks && detailQuery.data !== null) checksQuery.refresh();
    // Providers without a checks read answer null; their status comes from the detail.
    if (checksQuery.data === null) {
      void invalidate({
        environmentId: target.environmentId,
        input: { reference: target.input },
      }).finally(() => detailQuery.refresh());
    }
  };

  const handleRerun = async () => {
    if (rerunningRef.current) return;
    rerunningRef.current = true;
    setRerunning(true);
    const result = await rerunChecks({
      ...target,
      input: {
        ...target.input,
        check: currentCheck.name,
        ...(currentCheck.url ? { url: currentCheck.url } : {}),
      },
    }).finally(() => {
      rerunningRef.current = false;
      setRerunning(false);
    });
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
    const outcomes = result.value.checks;
    if (outcomes.length === 0) {
      Dialog.alert(gt`No failing checks to re-run`);
      return;
    }
    const failures = outcomes.filter((item) => !item.rerun);
    const rerunCount = outcomes.length - failures.length;
    if (failures.length > 0) {
      const single = outcomes.length === 1;
      Dialog.alert(
        rerunCount > 0 ? gt`Some checks could not be re-run` : gt`Couldn't re-run check`,
        failures
          .map((item) =>
            item.detail
              ? single
                ? item.detail
                : `${item.name}: ${item.detail}`
              : single
                ? gt`This check cannot be re-run from here.`
                : item.name,
          )
          .join("\n"),
      );
      return;
    }
    Dialog.alert(gt`Re-running check`, gt`${{ name: currentCheck.name }} was queued to re-run.`);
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
        {currentCheck.description ? (
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
            {currentCheck.description}
          </Text>
        ) : null}
      </View>

      {superseded ? (
        <View className="rounded-xl bg-grouped-card p-3">
          <Text className="text-xs leading-relaxed text-foreground-muted">
            <T>This check is no longer in the latest run.</T>
          </Text>
        </View>
      ) : null}

      {logsQuery.error && logsQuery.data !== null ? (
        <View className="rounded-xl bg-danger px-3 py-2.5">
          <Text className="text-xs font-t3-medium text-danger-foreground">
            <T>Couldn't refresh check logs</T>
          </Text>
          <Text className="mt-0.5 text-xs text-danger-foreground">{logsQuery.error}</Text>
        </View>
      ) : null}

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
          ) : currentCheck.status !== "pending" ? (
            <Text className="text-xs text-foreground-muted">
              <T>No log output was returned for this check.</T>
            </Text>
          ) : null}
        </View>
      ) : (
        <View className="gap-2">
          {entry.truncated || entry.detail ? (
            <Text className="text-xs text-foreground-muted">
              {entry.detail ? entry.detail : <T>Showing the end of the output.</T>}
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
