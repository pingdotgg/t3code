import { useAtomValue } from "@effect/atom-react";
import {
  fullTelemetryTargets,
  reviewedRaises,
  initialRaiseSelection,
  OFF_CONFIRMATION,
  planTelemetryChange,
  telemetryChangeStep,
  TIER_DESCRIPTIONS,
  TIER_LABELS,
  TIERS,
  type TelemetryChangeResult,
  type TelemetryHost,
} from "~/lib/telemetryFleet.logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useClientSettingsHydrationStatus } from "~/hooks/useSettings";
import { primaryTelemetryLockAtom, telemetryFleet } from "~/lib/telemetryFleet";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** This browser's level, or null until its settings load. */
function useLocalTelemetryTier(): TelemetryTier | null {
  return useSyncExternalStore(
    telemetryFleet.subscribeLocalTier,
    telemetryFleet.localTier,
    () => null,
  );
}

/** Why a host keeps its level, in a few words. */
function useHostNote() {
  const gt = useGT();
  return (host: TelemetryHost): string | null => {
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
        return host.status?.paused ? gt`Paused until its login shell answers` : null;
    }
  };
}

/**
 * What to say when an environment variable or a managed policy holds this device's own computer
 * at Off, such as "Telemetry is off on this computer. Locked by DO_NOT_TRACK."
 */
export function useTelemetryLockedOffMessage(): string | undefined {
  const gt = useGT();
  const note = useHostNote();
  const lock = useAtomValue(primaryTelemetryLockAtom);
  return lock?.status.effectiveTier === "off"
    ? `${gt`Telemetry is off on this computer.`} ${note(lock)}.`
    : undefined;
}

function HostList({ hosts }: { readonly hosts: ReadonlyArray<TelemetryHost> }) {
  const m = useMessages();
  const note = useHostNote();
  return (
    <ul className="w-full text-xs">
      {hosts.map((host) => (
        <li key={host.environmentId} className="flex items-baseline gap-3 py-0.5">
          <span className="min-w-0 flex-1 truncate text-foreground">{host.label}</span>
          <span className="shrink-0 text-muted-foreground">{note(host)}</span>
          <span className="w-14 shrink-0 text-end text-foreground">
            {host.status === undefined ? null : m(TIER_LABELS[host.status.effectiveTier])}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The device and host names a change did not reach, for the message under the control. */
function useFailedNames() {
  const gt = useGT();
  return (result: TelemetryChangeResult) => [
    ...(result.localSaved ? [] : [gt`this device`]),
    ...result.failed.map((host) => host.label),
  ];
}

/**
 * Confirms a change before it applies: turning telemetry off, a Minimal that sends more, or a
 * Full that turns on a host that is Off. A host that the change would raise is listed with a
 * checkbox, and only the checked ones follow it. Mount it while it is open: the checked hosts
 * are listed when it opened.
 */
function TelemetryChangeDialog({
  tier,
  apply,
  onClose,
}: {
  readonly tier: TelemetryTier;
  readonly apply: (
    tier: TelemetryTier,
    selectedRaises: ReadonlySet<EnvironmentId>,
  ) => Promise<TelemetryChangeResult>;
  /** Receives the names the change did not reach, or none when it was cancelled. */
  readonly onClose: (failed: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const note = useHostNote();
  const failedNames = useFailedNames();
  const local = useLocalTelemetryTier();
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [selected, setSelected] = useState(() => initialRaiseSelection(tier, local, hosts));
  const [saving, setSaving] = useState(false);

  const raised = reviewedRaises(tier, hosts);
  const plan = planTelemetryChange(tier, hosts, selected);
  const applied = [
    ...(local === tier && !telemetryFleet.hasUnsavedReduction() ? [] : [gt`this device`]),
    ...plan.writes.map(({ host }) => host.label),
  ].join(", ");
  const unchanged = plan.unchanged
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => {
      const why = note(host);
      return why === null ? host.label : `${host.label} (${why})`;
    })
    .join(", ");
  const confirm = () => {
    setSaving(true);
    void apply(tier, selected)
      .then((result) => onClose(failedNames(result)))
      .finally(() => setSaving(false));
  };

  return (
    <AlertDialog open onOpenChange={(open) => (open || saving ? undefined : onClose([]))}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {tier === "off"
              ? gt`Turn telemetry off?`
              : gt`Use ${{ level: m(TIER_LABELS[tier]) }} telemetry?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {m(tier === "off" ? OFF_CONFIRMATION : TIER_DESCRIPTIONS[tier])}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-3 px-6 pb-4 text-sm">
          {raised.length > 0 ? (
            <fieldset>
              <legend className="pb-1 text-xs text-muted-foreground">
                <T>Also send more from</T>
              </legend>
              {raised.map((host) => (
                <label
                  key={host.environmentId}
                  className="flex cursor-pointer items-center gap-2.5 py-1"
                >
                  <Checkbox
                    checked={selected.has(host.environmentId)}
                    disabled={saving}
                    onCheckedChange={(checked) => {
                      const next = new Set(selected);
                      if (checked) next.add(host.environmentId);
                      else next.delete(host.environmentId);
                      setSelected(next);
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate">{host.label}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{note(host)}</span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {applied === "" ? null : gt`Applies to: ${{ names: applied }}.`}
            {unchanged === "" ? null : <> {gt`Not changed: ${{ names: unchanged }}.`}</>}
          </p>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose disabled={saving} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button disabled={saving} onClick={confirm}>
            {tier === "off" ? gt`Turn off` : gt`Use ${{ level: m(TIER_LABELS[tier]) }}`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** How long a host has to report a level it saved before the row lists it as different. */
const HOST_REPORT_MS = 400;

/** The telemetry level of this device and the hosts it reaches. */
export function TelemetrySettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const failedNames = useFailedNames();
  const loaded = useLocalTelemetryTier();
  // Saving a reduction clears the retry without changing the level already shown.
  const unsaved = useSyncExternalStore(
    telemetryFleet.subscribeLocalTier,
    telemetryFleet.hasUnsavedReduction,
    () => false,
  );
  // Settings that cannot be read send nothing. The control shows Off and stays usable, so the
  // user can still lower their hosts.
  const unreadable = useClientSettingsHydrationStatus() === "failed";
  // A lock on this device's own computer decides the level here. The control shows it and
  // cannot change it.
  const lock = useAtomValue(primaryTelemetryLockAtom);
  const note = useHostNote();
  const tier = lock?.status.effectiveTier ?? loaded ?? (unreadable ? "off" : null);
  const hosts = useAtomValue(telemetryFleet.hostsAtom);
  const [confirming, setConfirming] = useState<TelemetryTier | null>(null);
  const [failed, setFailed] = useState<ReadonlyArray<string>>([]);
  const [pendingSaves, setPendingSaves] = useState(0);

  // The hosts each running change writes that were not listed when it began. This device shows the
  // new level first, so they differ until they report it. They are not listed, or raised, until then.
  const [writing, setWriting] = useState<ReadonlyArray<ReadonlySet<EnvironmentId>>>([]);
  const visibleHosts =
    writing.length === 0
      ? hosts
      : hosts.filter(
          (host) =>
            host.status?.effectiveTier === tier ||
            !writing.some((ids) => ids.has(host.environmentId)),
        );
  // Only the computers that are not at this device's level need a line.
  const differing = visibleHosts.filter(
    (host) =>
      host.status !== undefined &&
      // A paused computer sends nothing yet, so it is listed also at this level.
      (host.status.effectiveTier !== tier || host.status.paused === true),
  );
  // The menu cannot pick the level it shows, so this applies it again: to a computer that still
  // differs, or to this device after a save that failed.
  const canApplyAgain =
    lock === null &&
    tier !== null &&
    telemetryChangeStep(tier, loaded, visibleHosts, unsaved && pendingSaves === 0) !== "none";

  const apply = async (next: TelemetryTier, selectedRaises: ReadonlySet<EnvironmentId>) => {
    const ids = new Set(
      planTelemetryChange(next, hosts, selectedRaises)
        .writes.filter(({ host }) => !differing.includes(host))
        .map(({ host }) => host.environmentId),
    );
    setPendingSaves((count) => count + 1);
    setWriting((current) => [...current, ids]);
    const result = await telemetryFleet.apply(next, { selectedRaises });
    const settle = () => setWriting((current) => current.filter((other) => other !== ids));
    setPendingSaves((count) => count - 1);
    if (result.localSaved && result.failed.length === 0) setTimeout(settle, HOST_REPORT_MS);
    else settle();
    return result;
  };
  const choose = (next: TelemetryTier) => {
    setFailed([]);
    const step = telemetryFleet.changeStep(next);
    if (step === "confirm_off" || step === "review") setConfirming(next);
    else if (step === "apply") {
      void apply(
        next,
        new Set(fullTelemetryTargets(visibleHosts).map((host) => host.environmentId)),
      ).then((result) => setFailed(failedNames(result)));
    }
  };

  return (
    <SettingsRow
      {...setting("telemetry")}
      description={
        <>
          {lock !== null
            ? `${note(lock)}.`
            : tier === null
              ? gt`Loading…`
              : m(TIER_DESCRIPTIONS[tier])}{" "}
          <a
            className="underline underline-offset-2 hover:text-foreground"
            href={PRIVACY_POLICY_URL}
            target="_blank"
            rel="noreferrer noopener"
          >
            <T>Learn more</T>
          </a>
        </>
      }
      control={
        <div className="w-full sm:w-40">
          <Select
            value={tier}
            disabled={tier === null || lock !== null}
            onValueChange={(next) => {
              const chosen = TIERS.find((candidate) => candidate === next);
              if (chosen !== undefined) choose(chosen);
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Telemetry level`}>
              <SelectValue>{tier === null ? null : m(TIER_LABELS[tier])}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {TIERS.map((candidate) => (
                <SelectItem key={candidate} value={candidate}>
                  {m(TIER_LABELS[candidate])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {failed.length > 0 || differing.length > 0 || canApplyAgain ? (
        <div className="flex flex-col items-start gap-1 pb-2">
          {failed.length > 0 ? (
            <p role="alert" className="text-xs text-destructive">
              {gt`Not changed: ${{ names: failed.join(", ") }}.`}
            </p>
          ) : null}
          {differing.length > 0 ? <HostList hosts={differing} /> : null}
          {canApplyAgain ? (
            <Button
              variant="outline"
              size="xs"
              disabled={pendingSaves > 0}
              onClick={() => choose(tier)}
            >
              <T>Apply everywhere</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {confirming === null ? null : (
        <TelemetryChangeDialog
          tier={confirming}
          apply={apply}
          onClose={(names) => {
            setConfirming(null);
            setFailed(names);
          }}
        />
      )}
    </SettingsRow>
  );
}
