import { useAtomValue } from "@effect/atom-react";
import {
  isFailingPullRequestCheck,
  pullRequestCheckLogText,
  resolveLivePullRequestCheck,
  resolvePullRequestDetailChecks,
  selectPullRequestCheckLogEntry,
} from "@t3tools/client-runtime/pull-request-checks";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES } from "@t3tools/contracts/pullRequest";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useCallback, useMemo } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { forgeEnvironmentsAtom, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { usePullRequestRerun } from "./pullRequestActions.ts";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { checkStatus, toneColor } from "./pullRequestPresentation.ts";

const NO_CHECKS = Atom.make(AsyncResult.initial<null, never>(false));

/** apps/mobile's PullRequestCheckLogsScreen: tailed check logs, annotations, and re-runs. */
export function PullRequestCheckLogsScreen() {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const insets = useSafeArea("left", "right");
  const bottomInset = useBottomInset();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["PullRequestCheckLogs"];
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const baseDetail = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const pullRequestChecksSupported = useAtomValue(
    forgeEnvironmentsAtom,
    useCallback(
      (environments) =>
        environments.find((candidate) => candidate.environmentId === params.environmentId)
          ?.pullRequestChecks === true,
      [params.environmentId],
    ),
  );
  const liveChecksSupported = pullRequestChecksSupported && baseDetail !== null;
  const checks = AsyncResult.getOrElse(
    useAtomValue(liveChecksSupported ? pullRequests.checks(target) : NO_CHECKS),
    () => null,
  );
  const pr = useMemo(
    () => resolvePullRequestDetailChecks(baseDetail, checks, true),
    [baseDetail, checks],
  );
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const routeFallbackCheck = {
    name: params.checkName,
    status: params.checkStatus,
    description: params.checkDescription ?? null,
    url: params.checkUrl ?? null,
  };
  const resolvedCheck = resolveLivePullRequestCheck(
    pr?.checks ?? null,
    { name: params.checkName, url: params.checkUrl ?? null },
    routeFallbackCheck,
  );
  const currentCheck = resolvedCheck.check;
  const superseded = resolvedCheck.kind === "superseded";
  const canRerun =
    permissions.canRerunChecks &&
    resolvedCheck.kind === "live" &&
    isFailingPullRequestCheck(currentCheck);

  const logsTarget = {
    ...target,
    input: {
      ...target.input,
      check: currentCheck.name,
      ...(currentCheck.url ? { url: currentCheck.url } : {}),
      tailLines: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
      cacheStatus: currentCheck.status,
    },
  };
  const result = useAtomValue(pullRequests.checkLogs(logsTarget));
  const data = AsyncResult.getOrElse(result, () => null);
  const queryError = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;
  const loadError = data === null ? queryError : null;
  const refreshError = data !== null ? queryError : null;
  const entry = selectPullRequestCheckLogEntry(data?.checks, currentCheck);
  const externalUrl = entry?.url ?? currentCheck.url ?? null;
  const plainLog =
    entry?.log && entry.log.length > 0
      ? terminalOutputSpans(pullRequestCheckLogText(entry.log), TERMINAL_PALETTES.light)
          .map((span) => span.text)
          .join("")
      : "";
  const copyableText = entry?.log ?? entry?.detail ?? "";
  const status = checkStatus(currentCheck, m);
  const { openRerun, rerun } = usePullRequestRerun(params);
  const rerunning = openRerun !== null;

  const handleRefresh = () => {
    appAtomRegistry.refresh(pullRequests.checkLogs(logsTarget));
    if (liveChecksSupported) appAtomRegistry.refresh(pullRequests.checks(target));
    // Providers without a checks read answer null; their status comes from the detail.
    if (checks === null) {
      void runAtomCommand(
        appAtomRegistry,
        pullRequests.invalidate,
        { environmentId: target.environmentId, input: { reference: target.input } },
        { reportFailure: false },
      ).finally(() => appAtomRegistry.refresh(pullRequests.detail(target)));
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: currentCheck.name,
          subtitle: `#${params.number} · ${params.repository}`,
        }}
        actions={{
          items: [
            ...(copyableText.length > 0
              ? [
                  {
                    id: "copy",
                    title: m(msg("Copy check logs")),
                    systemImage: "doc.on.doc",
                  },
                ]
              : []),
            {
              id: "refresh",
              title: m(msg("Refresh check logs")),
              systemImage: "arrow.clockwise",
            },
          ],
          onSelect: (id) => {
            if (id === "copy" && copyableText.length > 0) copyText(copyableText);
            if (id === "refresh") handleRefresh();
          },
        }}
      />
      <ScrollPage gap={12} paddingTop={12} paddingBottom={20} paddingHorizontal={16}>
        <View key="status" layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name={status.icon} size={16} color={toneColor(theme, status.tone)} />
          <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
            {status.label}
          </Text>
          {currentCheck.description ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
              {currentCheck.description}
            </Text>
          ) : null}
        </View>

        {superseded ? (
          <View
            key="superseded"
            layout={{ padding: 12 }}
            style={{ background: theme.groupedCard, cornerRadius: 12 }}
          >
            <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
              {m(msg("This check is no longer in the latest run."))}
            </Text>
          </View>
        ) : null}

        {refreshError !== null ? (
          <View
            key="refresh-error"
            layout={{ padding: 12, gap: 4 }}
            style={{ background: theme.groupedCard, cornerRadius: 12 }}
          >
            <Text fontSize={13} fontWeight="medium" color={theme.danger} numberOfLines={0}>
              {m(msg("Couldn't refresh check logs"))}
            </Text>
            <Text fontSize={12} color={theme.danger} numberOfLines={0}>
              {refreshError}
            </Text>
          </View>
        ) : null}

        {data === null && loadError === null ? (
          <ListMessage key="loading" icon="ellipsis" title={m(msg("Loading check logs…"))} />
        ) : loadError !== null ? (
          <View key="error">
            <ListMessage
              icon="exclamationmark.circle"
              title={m(msg("Couldn't load check logs"))}
              detail={loadError}
            />
            <TextButton label={m(msg("Retry"))} onPress={handleRefresh} />
          </View>
        ) : entry === null ? (
          <ListMessage
            key="empty"
            icon="doc.text"
            title={m(msg("No check logs available"))}
            detail={m(msg("No log output was returned for this check."))}
          />
        ) : entry.log === null ? (
          <View key="no-log" layout={{ gap: 12 }}>
            {currentCheck.status === "pending" ? (
              <View
                layout={{ padding: 12 }}
                style={{ background: theme.groupedCard, cornerRadius: 12 }}
              >
                <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                  {m(
                    msg(
                      "Logs are not available yet while this job is still running. Open the check on the provider to follow live output.",
                    ),
                  )}
                </Text>
              </View>
            ) : null}
            {entry.detail ? (
              <View
                layout={{ padding: 12 }}
                style={{ background: theme.groupedCard, cornerRadius: 12 }}
              >
                <Text
                  fontSize={12}
                  color={theme.foreground}
                  numberOfLines={0}
                  {...(typography.monoFont ? { font: typography.monoFont } : {})}
                >
                  {entry.detail}
                </Text>
              </View>
            ) : currentCheck.status !== "pending" ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {m(msg("No log output was returned for this check."))}
              </Text>
            ) : null}
          </View>
        ) : (
          <View key="log" layout={{ gap: 8 }}>
            {entry.truncated || entry.detail ? (
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {entry.detail ?? m(msg("Showing the end of the output."))}
              </Text>
            ) : null}
            <View
              layout={{ padding: 12 }}
              style={{ background: theme.groupedCard, cornerRadius: 12 }}
            >
              <Text
                fontSize={11}
                color={theme.foreground}
                numberOfLines={0}
                {...(typography.monoFont ? { font: typography.monoFont } : {})}
              >
                {plainLog.length > 0 ? plainLog : m(msg("No output."))}
              </Text>
            </View>
          </View>
        )}
      </ScrollPage>
      {canRerun || externalUrl ? (
        <View
          layout={{
            gap: 8,
            paddingLeft: insets.left + 16,
            paddingRight: insets.right + 16,
            paddingTop: 12,
            paddingBottom: Math.max(16, bottomInset),
          }}
        >
          {canRerun ? (
            <Button
              label={
                rerunning
                  ? m(msg("Re-running…"))
                  : m(msg({ context: "verb, re-run CI check" })`Re-run`)
              }
              icon="arrow.clockwise"
              tone="primary"
              fullWidth
              disabled={rerunning}
              onPress={() => void rerun(currentCheck)}
            />
          ) : null}
          {externalUrl ? (
            <Button
              label={m(msg("Open on provider"))}
              icon="arrow.up.right"
              tone="secondary"
              fullWidth
              onPress={() => openUrl(externalUrl)}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
