import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES } from "@t3tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, showAlert } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { pullRequestTarget } from "./pullRequestDiff.ts";
import { usePullRequestPermissions } from "./pullRequestPermissions.ts";
import { checkStatus, isFailingCheck, toneColor } from "./pullRequestPresentation.ts";

/** apps/mobile's PullRequestCheckLogsScreen: tailed check logs, annotations, and re-runs. */
export function PullRequestCheckLogsScreen() {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const insets = useSafeArea("bottom", "left", "right");
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["PullRequestCheckLogs"];
  const target = pullRequestTarget(params);
  const pr = AsyncResult.getOrElse(useAtomValue(pullRequests.detail(target)), () => null);
  const permissions = usePullRequestPermissions(params.environmentId, pr);
  const check = {
    name: params.checkName,
    status: params.checkStatus,
    description: params.checkDescription ?? null,
    url: params.checkUrl ?? null,
  };
  const canRerun = permissions.canRerunChecks && isFailingCheck(check);

  const logsTarget = {
    ...target,
    input: {
      ...target.input,
      check: params.checkName,
      ...(params.checkUrl ? { url: params.checkUrl } : {}),
      tailLines: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES,
    },
  };
  const result = useAtomValue(pullRequests.checkLogs(logsTarget));
  const data = AsyncResult.getOrElse(result, () => null);
  const loadError =
    result._tag === "Failure" && data === null ? formatQueryError(result.cause) : null;
  const entry =
    data?.checks.find((item) => params.checkUrl !== undefined && item.url === params.checkUrl) ??
    data?.checks[0] ??
    null;
  const externalUrl = entry?.url ?? params.checkUrl ?? null;
  const plainLog =
    entry?.log && entry.log.length > 0
      ? terminalOutputSpans(entry.log, TERMINAL_PALETTES.light)
          .map((span) => span.text)
          .join("")
      : "";
  const copyableText = entry?.log ?? entry?.detail ?? "";
  const status = checkStatus(check, m);
  const [rerunning, setRerunning] = useState(false);

  const handleRerun = async () => {
    if (rerunning) return;
    setRerunning(true);
    const response = await runAtomCommand(
      appAtomRegistry,
      pullRequests.rerunChecks,
      {
        ...target,
        input: {
          ...target.input,
          check: params.checkName,
          ...(params.checkUrl ? { url: params.checkUrl } : {}),
        },
      },
      { reportFailure: false },
    );
    setRerunning(false);
    const failure = commandError(response);
    if (failure !== null) {
      showAlert(mNow(msg("Couldn't re-run check")), failure);
      return;
    }
    if (response._tag !== "Success") return;
    const outcome = response.value.checks[0];
    if (outcome && !outcome.rerun) {
      showAlert(
        mNow(msg("Couldn't re-run check")),
        outcome.detail ?? mNow(msg("This check cannot be re-run from here.")),
      );
      return;
    }
    showAlert(
      mNow(msg("Re-running check")),
      mNow(msg`${{ name: params.checkName }} was queued to re-run.`),
    );
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: params.checkName,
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
            if (id === "refresh") appAtomRegistry.refresh(pullRequests.checkLogs(logsTarget));
          },
        }}
      />
      <ScrollPage gap={12} paddingTop={12} paddingBottom={20} paddingHorizontal={16}>
        <View key="status" layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name={status.icon} size={16} color={toneColor(theme, status.tone)} />
          <Text fontSize={13} fontWeight="medium" color={theme.foreground}>
            {status.label}
          </Text>
          {params.checkDescription ? (
            <Text fontSize={12} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
              {params.checkDescription}
            </Text>
          ) : null}
        </View>

        {data === null && loadError === null ? (
          <ListMessage key="loading" icon="ellipsis" title={m(msg("Loading check logs…"))} />
        ) : loadError !== null ? (
          <View key="error">
            <ListMessage
              icon="exclamationmark.circle"
              title={m(msg("Couldn't load check logs"))}
              detail={loadError}
            />
            <TextButton
              label={m(msg("Retry"))}
              onPress={() => appAtomRegistry.refresh(pullRequests.checkLogs(logsTarget))}
            />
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
            {params.checkStatus === "pending" ? (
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
            ) : params.checkStatus !== "pending" ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {m(msg("No log output was returned for this check."))}
              </Text>
            ) : null}
          </View>
        ) : (
          <View key="log" layout={{ gap: 8 }}>
            {entry.truncated || entry.detail ? (
              <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                {entry.detail ??
                  m(
                    msg`Showing the last ${{ count: PULL_REQUEST_CHECK_LOG_DEFAULT_TAIL_LINES }} lines of output.`,
                  )}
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
            paddingBottom: Math.max(16, insets.bottom),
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
              onPress={() => void handleRerun()}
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
