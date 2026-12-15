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
  type TelemetryHost,
} from "@t3tools/client-runtime/state/telemetry-fleet";
import type { EnvironmentId, TelemetryTier } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { preferencesAtom, preferencesLoadedAtom } from "../../state/preferences.ts";
import { telemetryFleet } from "../../state/telemetry.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, ChoiceRow, ToggleRow } from "./controls.tsx";

/** The telemetry level this app applies to the computers it reaches. It sends nothing itself. */
export function TelemetrySection() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const loaded = useAtomValue(preferencesLoadedAtom);
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  // The fleet's level also covers a lower choice that could not be saved.
  const tier =
    useSyncExternalStore(telemetryFleet.subscribeLocalTier, telemetryFleet.localTier) ??
    preferences.telemetryTier;
  // Off and a raise to Minimal wait for confirmation.
  const [pending, setPending] = useState<{
    readonly tier: TelemetryTier;
    readonly selected: ReadonlySet<EnvironmentId>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);

  const note = (host: TelemetryHost): string | undefined => {
    switch (host.state) {
      case "locked":
        return host.status?.lockDetail === undefined
          ? m(msg("Locked"))
          : m(msg`Locked by ${{ source: host.status.lockDetail }}`);
      case "read_only":
        return m(msg("Read-only"));
      case "offline":
        return m(msg("Offline"));
      case "unsupported":
        return m(msg("Older version"));
      case "editable":
        return host.status?.paused ? m(msg("Paused until its login shell answers")) : undefined;
    }
  };
  const describe = (host: TelemetryHost) => {
    const level = host.status === undefined ? undefined : m(TIER_LABELS[host.status.effectiveTier]);
    return [host.label, [level, note(host)].filter(Boolean).join(", ")].join(": ");
  };

  const apply = (next: TelemetryTier, selectedRaises: ReadonlySet<EnvironmentId>) => {
    setBusy(true);
    void telemetryFleet
      .apply(next, { selectedRaises })
      .then((result) =>
        setFailed([
          ...(result.localSaved ? [] : [m(msg("this phone"))]),
          ...result.failed.map((host) => host.label),
        ]),
      )
      .finally(() => {
        setBusy(false);
        setPending(null);
      });
  };
  // The current level can be chosen again: a computer can still differ from this app's level.
  const choose = (next: TelemetryTier) => {
    if (busy) return;
    setFailed([]);
    const step = telemetryFleet.changeStep(next);
    if (step === "confirm_off" || step === "review") {
      setPending({ tier: next, selected: initialRaiseSelection(next, tier, hosts) });
    } else {
      setPending(null);
      if (step === "apply") {
        apply(next, new Set(fullTelemetryTargets(hosts).map((host) => host.environmentId)));
      }
    }
  };

  // Only the computers that are not at this app's level need a line.
  const differing = hosts.filter(
    (host) =>
      host.status !== undefined &&
      // A paused computer sends nothing yet, so it is listed also at this level.
      (host.status.effectiveTier !== tier || host.status.paused === true),
  );
  const plan = pending === null ? null : planTelemetryChange(pending.tier, hosts, pending.selected);
  const raised = pending === null ? [] : reviewedRaises(pending.tier, hosts);
  const unchanged = (plan?.unchanged ?? [])
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => describe(host));

  return (
    <>
      <GroupedSection
        key="telemetry"
        title={m(msg("Telemetry"))}
        footer={
          failed.length > 0
            ? m(msg`Not changed: ${{ names: failed.join(", ") }}.`)
            : differing.map(describe).join("\n")
        }
      >
        {TIERS.map((value) => (
          <ChoiceRow
            key={value}
            title={m(TIER_LABELS[value])}
            description={m(TIER_DESCRIPTIONS[value])}
            selected={(pending?.tier ?? tier) === value}
            disabled={!loaded || busy}
            onPress={() => choose(value)}
          />
        ))}
      </GroupedSection>

      {pending === null || plan === null ? null : (
        <GroupedSection
          key="telemetry-confirm"
          title={
            pending.tier === "off"
              ? m(msg("Turn telemetry off?"))
              : m(msg`Use ${{ level: m(TIER_LABELS[pending.tier]) }} telemetry?`)
          }
          footer={[
            pending.tier === "off" ? m(OFF_CONFIRMATION) : null,
            plan.writes.length > 0
              ? m(
                  msg`Applies to: ${{ names: plan.writes.map(({ host }) => host.label).join(", ") }}.`,
                )
              : null,
            unchanged.length > 0 ? m(msg`Not changed: ${{ names: unchanged.join("; ") }}.`) : null,
          ]
            .filter(Boolean)
            .join("\n\n")}
        >
          {raised.map((host) => (
            <ToggleRow
              key={host.environmentId}
              title={m(msg`Also send more from ${{ computer: host.label }}`)}
              {...(note(host) === undefined ? {} : { description: note(host)! })}
              value={pending.selected.has(host.environmentId)}
              disabled={busy}
              onChange={(on) => {
                const selected = new Set(pending.selected);
                if (on) selected.add(host.environmentId);
                else selected.delete(host.environmentId);
                setPending({ tier: pending.tier, selected });
              }}
            />
          ))}
          <ActionRow
            icon="checkmark"
            title={
              pending.tier === "off"
                ? m(msg("Turn off"))
                : m(msg`Use ${{ level: m(TIER_LABELS[pending.tier]) }}`)
            }
            busy={busy}
            onPress={() => apply(pending.tier, pending.selected)}
          />
          <ActionRow
            icon="xmark"
            title={m(msg("Cancel"))}
            disabled={busy}
            onPress={() => setPending(null)}
          />
        </GroupedSection>
      )}

      <GroupedSection key="telemetry-more">
        <ActionRow
          icon="arrow.up.right"
          title={m(msg("Learn more"))}
          onPress={() => openUrl(TELEMETRY_POLICY_URL)}
        />
      </GroupedSection>
    </>
  );
}
