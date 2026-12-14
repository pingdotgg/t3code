import { useAtomValue } from "@effect/atom-react";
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
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { wakeTarget } from "../power/environment-power";
import {
  environmentPowerRuntimeAtom,
  useEnvironmentPowerSettings,
  wakeEnvironment,
} from "../power/environment-power-state";
import {
  cancelFleetUpdateCheck,
  checkFleetUpdates,
  dismissFleetUpdateRun,
  retryFailedFleetUpdates,
  startFleetUpdate,
  useFleetRunMachineViews,
  useFleetUpdatePlan,
  useFleetUpdateRun,
} from "./fleetUpdateStore";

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

export function FleetUpdateSheet() {
  const navigation = useNavigation();
  const storeRun = useFleetUpdateRun();
  const [staleRunOnOpen] = useState<FleetUpdateRun | null>(() =>
    isFleetUpdateRunSettledSuccess(storeRun) ? storeRun : null,
  );
  const run = storeRun === staleRunOnOpen ? null : storeRun;
  const { plan, checking, machineCount } = useFleetUpdatePlan();
  const dismissingRef = useRef(false);
  const hasRun = run !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears a previously finished run on open, runs release and provider checks while open, and cancels them on unmount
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
  const gt = useGT();
  const m = useMessages();
  const [skippedExpanded, setSkippedExpanded] = useState(false);
  const { plan, checking, machineCount } = props;
  const { updatingRows, targetVersions, providerUpdateCount, runningThreads } = plan;
  const environments = useWorkspaceEnvironments();
  const settings = useEnvironmentPowerSettings();
  const requestedWake = useRef(new Set<string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- recheck once a machine woken from this sheet actually connects
  useEffect(() => {
    let recheck = false;
    for (const env of environments) {
      if (
        env.isEnabled &&
        env.connectionState === "connected" &&
        requestedWake.current.delete(env.environmentId)
      ) {
        recheck = true;
      }
    }
    if (recheck) void checkFleetUpdates();
  }, [environments]);
  const power = useAtomValue(environmentPowerRuntimeAtom);
  const sleeping = environments.filter((environment) => {
    const runtime = power.get(environment.environmentId);
    return (
      environment.isEnabled &&
      settings[environment.environmentId] !== undefined &&
      environment.connectionState !== "connected" &&
      (runtime?.mode === "asleep" || runtime?.mode === "waking") &&
      plan.skippedRows.some((row) => row.environmentId === environment.environmentId)
    );
  });
  const skippedRows = plan.skippedRows.filter(
    (row) => !sleeping.some((env) => env.environmentId === row.environmentId),
  );
  const hasUpdates = updatingRows.length > 0;
  const runningWarning = fleetRunningThreadsWarning(runningThreads, m);

  const title =
    updatingRows.length === 0
      ? checking
        ? gt`Checking for updates…`
        : plan.skippedRows.length > 0
          ? gt`Nothing to update`
          : gt`Up to date`
      : gt`${plural(
          { count: updatingRows.length },
          {
            one: part`Update ${{ count: updatingRows.length }} machine?`,
            other: part`Update ${{ count: updatingRows.length }} machines?`,
          },
        )}`;

  const versionSummary =
    targetVersions.length > 0
      ? gt`${{ product: "T3 Code" }} ${{ versions: targetVersions.join(", ") }}`
      : null;
  const providerSummary =
    providerUpdateCount > 0
      ? gt`${plural(
          { count: providerUpdateCount },
          {
            one: part`${{ count: providerUpdateCount }} provider update`,
            other: part`${{ count: providerUpdateCount }} provider updates`,
          },
        )}`
      : null;
  const subtitleParts = [
    versionSummary,
    providerSummary,
    checking && hasUpdates ? gt`Checking for more…` : null,
  ].filter((value): value is string => value !== null);

  return (
    <FitSheet
      header={
        <SheetHeader
          title={gt`Fleet updates`}
          onClose={props.onClose}
          actions={[
            {
              accessibilityLabel: gt`Check for updates`,
              icon: "arrow.clockwise",
              disabled: checking,
              loading: checking,
              onPress: props.onRecheck,
            },
          ]}
        />
      }
      footer={
        <View className="gap-3">
          {runningWarning !== null ? (
            <Text textRole="label" className="px-1 text-warning-foreground">
              {runningWarning}
            </Text>
          ) : null}
          <View className="flex-row items-center gap-3">
            <View className="flex-1">
              <Button label={gt`Cancel`} tone="secondary" fullWidth onPress={props.onClose} />
            </View>
            <View className="flex-1">
              <Button
                label={
                  updatingRows.length > 1
                    ? gt`Update all`
                    : gt({ context: "verb, confirms the update" })`Update`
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
      }
      showsVerticalScrollIndicator={false}
    >
      <View className="gap-1 px-1">
        <Text className="text-xl font-t3-bold text-foreground">{title}</Text>
        {subtitleParts.length > 0 ? (
          <View className="flex-row items-center gap-2">
            {checking ? <AppActivityIndicator size="small" /> : null}
            <Text textRole="footnote" className="min-w-0 flex-1 text-foreground-muted">
              {subtitleParts.join(" · ")}
            </Text>
          </View>
        ) : checking ? (
          <View className="flex-row items-center gap-2">
            <AppActivityIndicator size="small" />
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`${plural(
                { count: machineCount },
                {
                  one: part`Checking ${{ count: machineCount }} machine…`,
                  other: part`Checking ${{ count: machineCount }} machines…`,
                },
              )}`}
            </Text>
          </View>
        ) : !hasUpdates ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {plan.skippedRows.length > 0
              ? gt`All reachable machines are up to date.`
              : gt`All machines and providers are up to date.`}
          </Text>
        ) : null}
      </View>

      {updatingRows.length > 0 ? (
        <View className="overflow-hidden rounded-2xl bg-card">
          {updatingRows.map((row, index) => (
            <FleetUpdatePlanRow key={row.environmentId} row={row} separated={index > 0} />
          ))}
        </View>
      ) : null}

      {sleeping.map(({ environmentId, environmentLabel }) => {
        const runtime = power.get(environmentId);
        const waking = runtime?.mode === "waking";
        const target = wakeTarget(settings[environmentId], m);
        const blocker =
          "error" in target
            ? target.error
            : environments.some(
                  (env) =>
                    env.isEnabled &&
                    env.connectionState === "connected" &&
                    env.environmentId === target.environmentId,
                )
              ? null
              : gt`The machine that sends it isn't connected.`;
        return (
          <View key={environmentId} className="gap-1 rounded-2xl bg-card px-4 py-3">
            <View className="flex-row items-center gap-2">
              <SymbolView name="moon" size={16} tintColorClassName="accent-icon-muted" />
              <Text className="flex-1 font-t3-medium text-foreground">{environmentLabel}</Text>
              <Button
                label={waking ? gt`Waking…` : gt`Wake and recheck`}
                tone="text"
                disabled={waking || blocker !== null}
                onPress={() => {
                  requestedWake.current.add(environmentId);
                  void wakeEnvironment(environmentId);
                }}
              />
            </View>
            {blocker || runtime?.error ? (
              <Text textRole="footnote" className="text-warning-foreground">
                {blocker ?? runtime?.error}
              </Text>
            ) : null}
          </View>
        );
      })}

      {skippedRows.length > 0 ? (
        <View className="gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: skippedExpanded }}
            onPress={() => setSkippedExpanded((value) => !value)}
            className="flex-row items-center gap-1.5 self-start px-1 py-1 active:opacity-70"
          >
            <SymbolView
              name={skippedExpanded ? "chevron.down" : "chevron.right"}
              size={12}
              tintColorClassName="accent-icon-muted"
            />
            <Text textRole="label" className="font-t3-medium text-foreground-muted">
              {gt`${plural(
                { count: skippedRows.length },
                {
                  one: part`${{ count: skippedRows.length }} skipped`,
                  other: part`${{ count: skippedRows.length }} skipped`,
                },
              )}`}
            </Text>
          </Pressable>
          {skippedExpanded ? (
            <View className="gap-2 rounded-2xl bg-subtle px-4 py-3">
              {skippedRows.map((row) => (
                <View key={row.environmentId} className="gap-0.5">
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className="font-t3-medium text-foreground"
                  >
                    {row.label}
                  </Text>
                  <Text textRole="label" className="text-foreground-muted">
                    {row.skipped}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </FitSheet>
  );
}

function FleetUpdatePlanRow(props: { readonly row: FleetUpdateRow; readonly separated: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { row } = props;
  const providerList = row.providers.map((provider) => provider.displayName).join(", ");

  return (
    <View
      className={
        props.separated ? "gap-1 border-t border-border-subtle px-4 py-3" : "gap-1 px-4 py-3"
      }
    >
      <View className="flex-row items-center justify-between gap-2">
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 text-base font-t3-semibold text-foreground"
        >
          {row.label}
        </Text>
        {row.runningThreads > 0 ? (
          <Text textRole="label" className="font-t3-medium text-warning-foreground">
            {gt`${plural(
              { count: row.runningThreads },
              {
                one: part`${{ count: row.runningThreads }} running`,
                other: part`${{ count: row.runningThreads }} running`,
              },
            )}`}
          </Text>
        ) : null}
      </View>
      {row.server !== null ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {`${m(FLEET_SERVER_KIND_LABELS[row.server.kind])} · ${row.server.fromVersion} → ${row.server.targetVersion}`}
        </Text>
      ) : row.skipped !== null ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`T3 Code: Skipped`}
        </Text>
      ) : null}
      {providerList.length > 0 ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Providers: ${{ providers: providerList }}`}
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
  const gt = useGT();
  const m = useMessages();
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
    ? gt`Updating fleet…`
    : hasFailures
      ? gt`Update finished with errors`
      : gt`Fleet updated`;

  const subtitle =
    counts.failed > 0
      ? gt`${{ done: counts.done }} of ${{ total: counts.total }} updated · ${{ failed: counts.failed }} failed`
      : gt`${{ done: counts.done }} of ${{ total: counts.total }} updated`;

  const handleDismiss = props.onDismiss;

  return (
    <FitSheet
      header={<SheetHeader title={gt`Fleet updates`} onClose={props.onClose} />}
      footer={
        active ? (
          <Button label={gt`Close`} tone="secondary" fullWidth onPress={props.onClose} />
        ) : canRetry ? (
          <View className="flex-row items-center gap-3">
            <View className="flex-1">
              <Button label={gt`Dismiss`} tone="secondary" fullWidth onPress={handleDismiss} />
            </View>
            <View className="flex-1">
              <Button
                label={gt`Retry`}
                icon="arrow.clockwise"
                tone="primary"
                fullWidth
                onPress={() => void retryFailedFleetUpdates()}
              />
            </View>
          </View>
        ) : (
          <Button label={gt`Done`} tone="primary" fullWidth onPress={handleDismiss} />
        )
      }
      showsVerticalScrollIndicator={false}
    >
      <View className="gap-1 px-1">
        <Text className="text-xl font-t3-bold text-foreground">{title}</Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {subtitle}
        </Text>
      </View>

      <View className="overflow-hidden rounded-2xl bg-card">
        {views.map(({ machine, status }, index) => {
          const isMachineActive = status !== "done" && status !== "failed" && status !== "waiting";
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
            <View
              key={machine.environmentId}
              className={
                index > 0 ? "gap-1.5 border-t border-border-subtle px-4 py-3" : "gap-1.5 px-4 py-3"
              }
            >
              <View className="flex-row items-center gap-3">
                <View className="size-5 items-center justify-center">
                  {isMachineActive ? (
                    <AppActivityIndicator size="small" />
                  ) : status === "done" ? (
                    <SymbolView
                      name="checkmark.circle.fill"
                      size={18}
                      tintColorClassName="accent-primary-text"
                    />
                  ) : status === "failed" ? (
                    <SymbolView
                      name="exclamationmark.triangle"
                      size={18}
                      tintColorClassName="accent-danger-foreground"
                    />
                  ) : (
                    <SymbolView name="clock" size={16} tintColorClassName="accent-icon-muted" />
                  )}
                </View>
                <View className="min-w-0 flex-1">
                  <Text numberOfLines={1} className="text-base font-t3-medium text-foreground">
                    {machine.label}
                  </Text>
                  {targetsSummary.length > 0 ? (
                    <Text textRole="label" numberOfLines={1} className="text-foreground-muted">
                      {targetsSummary}
                    </Text>
                  ) : null}
                </View>
                <Text
                  textRole="label"
                  className={
                    status === "failed"
                      ? "font-t3-medium text-danger-foreground"
                      : "text-foreground-muted"
                  }
                >
                  {statusLabel}
                </Text>
              </View>
              {machine.failure !== null ? (
                <Text selectable textRole="label" className="pl-8 text-danger-foreground">
                  {machine.failure}
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>

      {active ? (
        <Text textRole="label" className="px-1 text-foreground-muted">
          {gt`Updates continue in the background if you close this sheet.`}
        </Text>
      ) : null}
    </FitSheet>
  );
}
