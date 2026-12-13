import {
  countFleetRunUpdated,
  FLEET_RUN_STATUS_LABELS,
  FLEET_SERVER_KIND_LABELS,
  fleetRunningThreadsWarning,
  formatFleetUpdateElapsed,
  hasFleetUpdateRunFailures,
  isFleetUpdateRunActive,
  isFleetUpdateRunSettledSuccess,
  type FleetUpdateRow,
  type FleetUpdateRun,
} from "@t3tools/client-runtime/fleet-update";
import { msg, part, plural } from "gt-i18n";
import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  cancelFleetUpdateCheck,
  checkFleetUpdates,
  dismissFleetUpdateRun,
  retryFailedFleetUpdates,
  startFleetUpdate,
  useFleetRunMachineViews,
  useFleetUpdatePlan,
  useFleetUpdateRun,
} from "./fleetUpdateStore.ts";

function useNow(intervalMs: number | null): number {
  const step = intervalMs ?? 60_000;
  const subscribe = (onChange: () => void) => {
    if (intervalMs === null) return () => {};
    const timer = setInterval(onChange, intervalMs);
    return () => clearInterval(timer);
  };
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(Date.now() / step) * step,
    () => Math.floor(Date.now() / step) * step,
  );
}

export function FleetUpdateScreen() {
  const navigation = useNavigation();
  const storeRun = useFleetUpdateRun();
  const [staleRunOnOpen] = useState<FleetUpdateRun | null>(() =>
    isFleetUpdateRunSettledSuccess(storeRun) ? storeRun : null,
  );
  const run = storeRun === staleRunOnOpen ? null : storeRun;
  const { plan, checking, machineCount } = useFleetUpdatePlan();
  const dismissingRef = useRef(false);
  const hasRun = run !== null;

  useEffect(() => {
    if (hasRun || dismissingRef.current) return;
    if (staleRunOnOpen !== null) {
      dismissFleetUpdateRun(staleRunOnOpen);
    }
    void checkFleetUpdates();
    return () => cancelFleetUpdateCheck();
  }, [hasRun, staleRunOnOpen]);

  const handleClose = () => {
    if (run !== null && !isFleetUpdateRunActive(run) && !hasFleetUpdateRunFailures(run)) {
      dismissingRef.current = true;
      dismissFleetUpdateRun();
    }
    navigation.goBack();
  };

  const handleDismiss = () => {
    dismissingRef.current = true;
    dismissFleetUpdateRun();
    navigation.goBack();
  };

  if (run !== null) {
    return <FleetUpdateProgressView run={run} onClose={handleClose} onDismiss={handleDismiss} />;
  }

  return (
    <FleetUpdatePlanView
      plan={plan}
      checking={checking}
      machineCount={machineCount}
      onClose={handleClose}
      onRecheck={() => void checkFleetUpdates()}
      onConfirm={() => void startFleetUpdate(plan)}
    />
  );
}

function FleetUpdatePlanView(props: {
  readonly plan: ReturnType<typeof useFleetUpdatePlan>["plan"];
  readonly checking: boolean;
  readonly machineCount: number;
  readonly onClose: () => void;
  readonly onRecheck: () => void;
  readonly onConfirm: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom");
  const [skippedExpanded, setSkippedExpanded] = useState(false);
  const { plan, checking, machineCount } = props;
  const { updatingRows, skippedRows, targetVersions, providerUpdateCount, runningThreads } = plan;
  const hasUpdates = updatingRows.length > 0;
  const runningWarning = fleetRunningThreadsWarning(runningThreads, m);

  const title =
    updatingRows.length === 0
      ? checking
        ? m(msg("Checking for updates…"))
        : skippedRows.length > 0
          ? m(msg("Nothing to update"))
          : m(msg("Up to date"))
      : m(
          msg`${plural(
            { count: updatingRows.length },
            {
              one: part`Update ${{ count: updatingRows.length }} machine?`,
              other: part`Update ${{ count: updatingRows.length }} machines?`,
            },
          )}`,
        );

  const versionSummary =
    targetVersions.length > 0
      ? m(msg`${{ product: "T3 Code" }} ${{ versions: targetVersions.join(", ") }}`)
      : null;
  const providerSummary =
    providerUpdateCount > 0
      ? m(
          msg`${plural(
            { count: providerUpdateCount },
            {
              one: part`${{ count: providerUpdateCount }} provider update`,
              other: part`${{ count: providerUpdateCount }} provider updates`,
            },
          )}`,
        )
      : null;
  const subtitleParts = [
    versionSummary,
    providerSummary,
    checking && hasUpdates ? m(msg("Checking for more…")) : null,
  ].filter((value): value is string => value !== null);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        actions={{
          items: [
            {
              id: "recheck",
              title: m(msg("Check for updates")),
              systemImage: "arrow.clockwise",
            },
          ],
          onSelect: () => {
            if (!checking) props.onRecheck();
          },
        }}
      />
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={16}
        paddingHorizontal={20}
        background={theme.screen}
      >
        <View layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
          <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {title}
          </Text>
          {subtitleParts.length > 0 ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {checking ? <ActivityIndicator layout={{ width: 16, height: 16 }} /> : null}
              <Text fontSize={14} color={theme.secondary} numberOfLines={0} layout={{ flex: 1 }}>
                {subtitleParts.join(" · ")}
              </Text>
            </View>
          ) : checking ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <ActivityIndicator layout={{ width: 16, height: 16 }} />
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {m(
                  msg`${plural(
                    { count: machineCount },
                    {
                      one: part`Checking ${{ count: machineCount }} machine…`,
                      other: part`Checking ${{ count: machineCount }} machines…`,
                    },
                  )}`,
                )}
              </Text>
            </View>
          ) : !hasUpdates ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {skippedRows.length > 0
                ? m(msg("All reachable machines are up to date."))
                : m(msg("All machines and providers are up to date."))}
            </Text>
          ) : null}
        </View>

        {updatingRows.length > 0 ? (
          <View
            layout={{ overflow: "hidden" }}
            style={{ background: theme.groupedCard, cornerRadius: 20 }}
          >
            {updatingRows.map((row, index) => (
              <Fragment key={row.environmentId}>
                {index > 0 ? (
                  <View
                    layout={{ height: 1, marginLeft: 16 }}
                    style={{ background: theme.separator }}
                  />
                ) : null}
                <FleetUpdatePlanRow row={row} />
              </Fragment>
            ))}
          </View>
        ) : null}

        {skippedRows.length > 0 ? (
          <View layout={{ gap: 8 }}>
            <Pressable
              onPress={() => setSkippedExpanded((value) => !value)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingLeft: 4,
                paddingRight: 4,
                paddingTop: 4,
                paddingBottom: 4,
                alignSelf: "flex-start",
              }}
            >
              <Icon
                name={skippedExpanded ? "chevron.down" : "chevron.right"}
                size={12}
                color={theme.iconMuted}
              />
              <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
                {m(
                  msg`${plural(
                    { count: skippedRows.length },
                    {
                      one: part`${{ count: skippedRows.length }} skipped`,
                      other: part`${{ count: skippedRows.length }} skipped`,
                    },
                  )}`,
                )}
              </Text>
            </Pressable>
            {skippedExpanded ? (
              <View
                layout={{
                  gap: 8,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
                style={{ background: theme.subtle, cornerRadius: 16 }}
              >
                {skippedRows.map((row) => (
                  <View key={row.environmentId} layout={{ gap: 2 }}>
                    <Text
                      fontSize={14}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {row.label}
                    </Text>
                    <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                      {row.skipped ?? ""}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollPage>

      <View
        layout={{
          gap: 10,
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 16),
        }}
        style={{ background: theme.screen }}
      >
        {runningWarning !== null ? (
          <Text fontSize={13} color={theme.warningForeground} numberOfLines={0}>
            {runningWarning}
          </Text>
        ) : null}
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View layout={{ flex: 1 }}>
            <Button label={m(msg("Cancel"))} tone="secondary" fullWidth onPress={props.onClose} />
          </View>
          <View layout={{ flex: 1 }}>
            <Button
              label={
                updatingRows.length > 1
                  ? m(msg("Update all"))
                  : m(msg({ context: "verb, confirms the update" })`Update`)
              }
              icon="arrow.up.circle"
              tone="primary"
              fullWidth
              disabled={!hasUpdates}
              onPress={props.onConfirm}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

function FleetUpdatePlanRow(props: { readonly row: FleetUpdateRow }) {
  const theme = useTheme();
  const m = useMessages();
  const { row } = props;
  const providerList = row.providers.map((provider) => provider.displayName).join(", ");

  return (
    <View layout={{ gap: 4, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={16}
          fontWeight="semibold"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1, minWidth: 0 }}
        >
          {row.label}
        </Text>
        {row.runningThreads > 0 ? (
          <Text fontSize={13} fontWeight="medium" color={theme.warningForeground}>
            {m(
              msg`${plural(
                { count: row.runningThreads },
                {
                  one: part`${{ count: row.runningThreads }} running`,
                  other: part`${{ count: row.runningThreads }} running`,
                },
              )}`,
            )}
          </Text>
        ) : null}
      </View>
      {row.server !== null ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {`${m(FLEET_SERVER_KIND_LABELS[row.server.kind])} · ${row.server.fromVersion} → ${row.server.targetVersion}`}
        </Text>
      ) : row.skipped !== null ? (
        <Text fontSize={14} color={theme.secondary}>
          {m(msg("T3 Code: Skipped"))}
        </Text>
      ) : null}
      {providerList.length > 0 ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg`Providers: ${{ providers: providerList }}`)}
        </Text>
      ) : null}
    </View>
  );
}

function FleetUpdateProgressView(props: {
  readonly run: FleetUpdateRun;
  readonly onClose: () => void;
  readonly onDismiss: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const insets = useSafeArea("bottom");
  const { run } = props;
  const views = useFleetRunMachineViews(run);
  const active = isFleetUpdateRunActive(run);
  const hasFailures = hasFleetUpdateRunFailures(run);
  const counts = countFleetRunUpdated(run);
  const now = useNow(active ? 30_000 : null);
  const canRetry =
    !active &&
    run.machines.some((machine) => machine.result === "failed" && machine.server !== null);

  const title = active
    ? m(msg("Updating fleet…"))
    : hasFailures
      ? m(msg("Update finished with errors"))
      : m(msg("Fleet updated"));

  const subtitle =
    counts.failed > 0
      ? m(
          msg`${{ done: counts.done }} of ${{ total: counts.total }} updated · ${{ failed: counts.failed }} failed`,
        )
      : m(msg`${{ done: counts.done }} of ${{ total: counts.total }} updated`);

  const handleDismiss = props.onDismiss;

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar itemStyle="standard" />
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={16}
        paddingHorizontal={20}
        background={theme.screen}
      >
        <View layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
          <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {title}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {subtitle}
          </Text>
        </View>

        <View
          layout={{ overflow: "hidden" }}
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
        >
          {views.map(({ machine, status }, index) => {
            const isMachineActive =
              status !== "done" && status !== "failed" && status !== "waiting";
            const statusLabel = isMachineActive
              ? `${m(FLEET_RUN_STATUS_LABELS[status])} ${formatFleetUpdateElapsed(now - machine.startedAt, m)}`
              : m(FLEET_RUN_STATUS_LABELS[status]);
            const targetsSummary = [
              machine.server?.targetVersion ?? null,
              machine.providerNames.length > 0 ? machine.providerNames.join(", ") : null,
            ]
              .filter((value): value is string => value !== null)
              .join(" · ");

            return (
              <Fragment key={machine.environmentId}>
                {index > 0 ? (
                  <View
                    layout={{ height: 1, marginLeft: 16 }}
                    style={{ background: theme.separator }}
                  />
                ) : null}
                <View
                  layout={{
                    gap: 6,
                    paddingLeft: 16,
                    paddingRight: 16,
                    paddingTop: 12,
                    paddingBottom: 12,
                  }}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                    <View
                      layout={{
                        width: 20,
                        height: 20,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {isMachineActive ? (
                        <ActivityIndicator layout={{ width: 18, height: 18 }} />
                      ) : status === "done" ? (
                        <Icon name="checkmark.circle.fill" size={18} color={theme.primaryText} />
                      ) : status === "failed" ? (
                        <Icon name="exclamationmark.triangle" size={18} color={theme.danger} />
                      ) : (
                        <Icon name="clock" size={16} color={theme.iconMuted} />
                      )}
                    </View>
                    <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text
                        fontSize={16}
                        fontWeight="medium"
                        color={theme.foreground}
                        numberOfLines={1}
                      >
                        {machine.label}
                      </Text>
                      {targetsSummary.length > 0 ? (
                        <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
                          {targetsSummary}
                        </Text>
                      ) : null}
                    </View>
                    <Text
                      fontSize={13}
                      fontWeight={status === "failed" ? "medium" : "regular"}
                      color={status === "failed" ? theme.danger : theme.secondary}
                    >
                      {statusLabel}
                    </Text>
                  </View>
                  {machine.failure !== null ? (
                    <Text
                      fontSize={13}
                      color={theme.danger}
                      numberOfLines={0}
                      layout={{ paddingLeft: 32 }}
                    >
                      {machine.failure}
                    </Text>
                  ) : null}
                </View>
              </Fragment>
            );
          })}
        </View>

        {active ? (
          <Text
            fontSize={13}
            color={theme.secondary}
            numberOfLines={0}
            layout={{ paddingLeft: 4, paddingRight: 4 }}
          >
            {m(msg("Updates continue in the background if you close this sheet."))}
          </Text>
        ) : null}
      </ScrollPage>

      <View
        layout={{
          paddingLeft: 20,
          paddingRight: 20,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 16),
        }}
        style={{ background: theme.screen }}
      >
        {active ? (
          <Button label={m(msg("Close"))} tone="secondary" fullWidth onPress={props.onClose} />
        ) : canRetry ? (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg("Dismiss"))}
                tone="secondary"
                fullWidth
                onPress={handleDismiss}
              />
            </View>
            <View layout={{ flex: 1 }}>
              <Button
                label={m(msg("Retry"))}
                icon="arrow.clockwise"
                tone="primary"
                fullWidth
                onPress={() => void retryFailedFleetUpdates()}
              />
            </View>
          </View>
        ) : (
          <Button label={m(msg("Done"))} tone="primary" fullWidth onPress={handleDismiss} />
        )}
      </View>
    </View>
  );
}
