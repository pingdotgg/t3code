import { useAtomValue } from "@effect/atom-react";
import {
  fullTelemetryTargets,
  reviewedRaises,
  initialRaiseSelection,
  OFF_CONFIRMATION,
  planTelemetryChange,
  TELEMETRY_POLICY_URL,
  TIER_DESCRIPTIONS,
  TIER_LABELS,
  TIERS,
  type TelemetryChangeResult,
  type TelemetryHost,
} from "@t3tools/client-runtime/state/telemetry-fleet";
import type { TelemetryTier } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { telemetryFleet } from "./mobileTelemetry";

const PHONE_NOTE = msg("This phone also sends crash reports.");

/** Why a host keeps its level, in a few words. */
function useHostNote() {
  const gt = useGT();
  return (host: TelemetryHost): string | undefined => {
    switch (host.state) {
      case "locked":
        return host.status?.lockDetail === undefined
          ? gt`Locked`
          : gt`Locked by ${{ source: host.status.lockDetail }}`;
      case "read_only":
        return gt`Read-only`;
      case "offline":
        return gt`Offline`;
      case "unsupported":
        return gt`Older version`;
      case "editable":
        return host.status?.paused ? gt`Paused until its login shell answers` : undefined;
    }
  };
}

/** The names a change did not reach, for the message under the control. */
function useFailedNames() {
  const gt = useGT();
  return (result: TelemetryChangeResult) => [
    ...(result.localSaved ? [] : [gt`this phone`]),
    ...result.failed.map((host) => host.label),
  ];
}

/** The level this phone sends at now, also while a lower choice could not be saved. */
function useLocalTier() {
  return useSyncExternalStore(telemetryFleet.subscribeLocalTier, telemetryFleet.localTier);
}

/**
 * Confirms Off, a Minimal that sends more, or a Full that turns on a computer that is Off. Only
 * the computers checked here are raised. Mount it while the review is open: the checked
 * computers are the ones listed when it opened.
 */
function TelemetryChangeReview({
  tier,
  busy,
  setBusy,
  onClose,
}: {
  readonly tier: TelemetryTier;
  /** Shared with the level menu, so no other level is chosen while this one is applied. */
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  /** Receives the names the change did not reach, or none when it was cancelled. */
  readonly onClose: (failed: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const failedNames = useFailedNames();
  const local = useLocalTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [selected, setSelected] = useState(() => initialRaiseSelection(tier, local, hosts));

  const plan = planTelemetryChange(tier, hosts, selected);
  const raised = reviewedRaises(tier, hosts);
  const applied = [
    ...(tier === local && !telemetryFleet.hasUnsavedReduction() ? [] : [gt`this phone`]),
    ...plan.writes.map(({ host }) => host.label),
  ].join(", ");
  const unchanged = plan.unchanged
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => `${host.label} (${note(host) ?? gt`not changed`})`)
    .join(", ");
  const confirm = () => {
    setBusy(true);
    void telemetryFleet
      .apply(tier, { selectedRaises: selected })
      .then((result) => onClose(failedNames(result)))
      .finally(() => setBusy(false));
  };

  return (
    <SettingsSection
      title={
        tier === "off"
          ? gt`Turn telemetry off?`
          : gt`Use ${{ level: m(TIER_LABELS[tier]) }} telemetry?`
      }
      footer={[
        m(tier === "off" ? OFF_CONFIRMATION : TIER_DESCRIPTIONS[tier]),
        applied === "" ? null : gt`Applies to: ${{ names: applied }}.`,
        unchanged === "" ? null : gt`Not changed: ${{ names: unchanged }}.`,
      ]
        .filter((line) => line !== null)
        .join("\n\n")}
    >
      {raised.map((host) => (
        <SettingsSwitchRow
          key={host.environmentId}
          icon="desktopcomputer"
          label={gt`Also send more from ${{ computer: host.label }}`}
          subtitle={note(host)}
          disabled={busy}
          value={selected.has(host.environmentId)}
          onValueChange={(on) => {
            const next = new Set(selected);
            if (on) next.add(host.environmentId);
            else next.delete(host.environmentId);
            setSelected(next);
          }}
        />
      ))}
      <ListActionRow
        icon="checkmark"
        label={tier === "off" ? gt`Turn off` : gt`Use ${{ level: m(TIER_LABELS[tier]) }}`}
        loading={busy}
        onPress={confirm}
      />
      <ListActionRow icon="xmark" label={gt`Cancel`} disabled={busy} onPress={() => onClose([])} />
    </SettingsSection>
  );
}

/**
 * Chooses a level from one control. A change that needs a yes opens the review; any other
 * applies at once.
 */
function useTelemetryChoice() {
  const failedNames = useFailedNames();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [pending, setPending] = useState<TelemetryTier | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  // The current level can be chosen again: a computer can still differ from this phone.
  const choose = (next: TelemetryTier) => {
    if (busy) return;
    setFailed([]);
    const step = telemetryFleet.changeStep(next);
    setPending(step === "confirm_off" || step === "review" ? next : null);
    if (step !== "apply") return;
    setBusy(true);
    void telemetryFleet
      .apply(next, {
        selectedRaises: new Set(fullTelemetryTargets(hosts).map((host) => host.environmentId)),
      })
      .then((result) => setFailed(failedNames(result)))
      .finally(() => setBusy(false));
  };
  const review =
    pending === null ? null : (
      <TelemetryChangeReview
        key={pending}
        tier={pending}
        busy={busy}
        setBusy={setBusy}
        onClose={(names) => {
          setFailed(names);
          setPending(null);
        }}
      />
    );
  return { pending, busy, failed, choose, review };
}

/** The telemetry level of this phone and the computers it reaches. */
export function TelemetryLevelSection() {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const tier = useLocalTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const { busy, failed, choose, review } = useTelemetryChoice();
  // The level in force. A level the user has not confirmed shows only in the review.
  const shown = tier;
  // Only the computers that are not at this phone's level need a row.
  const differing = hosts.filter(
    (host) =>
      host.status !== undefined &&
      // A paused computer sends nothing yet, so it is listed also at this level.
      (host.status.effectiveTier !== tier || host.status.paused === true),
  );
  // The menu's current level can be chosen again: a computer can still differ from this phone.
  return (
    <View className="gap-6">
      <SettingsSection
        title={gt`Telemetry`}
        footer={
          shown === null
            ? undefined
            : failed.length > 0
              ? gt`Not changed: ${{ names: failed.join(", ") }}.`
              : shown === "off"
                ? m(TIER_DESCRIPTIONS.off)
                : [m(TIER_DESCRIPTIONS[shown]), m(PHONE_NOTE)].join(" ")
        }
      >
        <Menu
          title={gt`Telemetry level`}
          actions={TIERS.map((value) => ({
            id: value,
            title: m(TIER_LABELS[value]),
            state: value === shown ? ("on" as const) : ("off" as const),
          }))}
          onPressAction={({ nativeEvent }) => {
            const chosen = TIERS.find((value) => value === nativeEvent.event);
            if (chosen !== undefined && tier !== null) choose(chosen);
          }}
        >
          <SettingsRow
            disabled={tier === null || busy}
            icon="tray.and.arrow.up"
            label={gt`Telemetry level`}
            valuePosition="trailing"
            value={shown === null ? undefined : m(TIER_LABELS[shown])}
          />
        </Menu>
        {differing.map((host) => (
          <ListRowLayout
            key={host.environmentId}
            icon="desktopcomputer"
            label={host.label}
            description={note(host)}
            {...(host.status === undefined
              ? {}
              : { detail: m(TIER_LABELS[host.status.effectiveTier]) })}
          />
        ))}
        <ListActionRow
          icon="arrow.up.right"
          label={gt`Learn more`}
          onPress={() => void tryOpenExternalUrl(TELEMETRY_POLICY_URL)}
        />
      </SettingsSection>

      {review}
    </View>
  );
}
