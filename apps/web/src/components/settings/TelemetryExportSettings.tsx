import { useAtomValue } from "@effect/atom-react";
import {
  isHttpUrl,
  runningTelemetryOverride,
  TELEMETRY_SIGNALS,
  type TelemetryEndpointCheck,
  telemetryEndpointStatus,
  type TelemetrySignalKey,
} from "@t3tools/client-runtime/server-diagnostics";
import type { OtlpSignal } from "@t3tools/contracts/server";
import { useEffect, useEffectEvent, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings } from "./useScopedSettings";
import { SettingsSection } from "./settingsLayout";
import { SettingsScopeNotice } from "./SettingsScopeNotice";

const STATUS_DOTS = {
  neutral: "bg-muted-foreground/40",
  pending: "bg-warning",
  connected: "bg-success",
  failed: "bg-destructive",
} as const;

export function TelemetryExportSettings() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  if (scope.kind !== "environment" || !environment) {
    return (
      <SettingsSection title={gt`OpenTelemetry export`} id="telemetry-export">
        <SettingsScopeNotice target="environment">
          {gt`Choose one environment to configure its telemetry exports.`}
        </SettingsScopeNotice>
      </SettingsSection>
    );
  }
  return <TelemetryExportForm key={environment.environmentId} />;
}

function TelemetryExportForm() {
  const messages = useMessages();
  const gt = useGT();
  const { environment } = useSettingsScope();
  const saved = useScopedSettings((settings) => settings.observability);
  const [draft, setDraft] = useState<Partial<typeof saved>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const environmentId = environment?.environmentId;
  const canEdit = useAtomValue(
    serverEnvironment.checkOtlpEndpoint.permissionAtom(environmentId ?? null),
  );
  const canCheck =
    canEdit && environment?.serverConfig?.environment.capabilities.otlpEndpointCheck === true;
  const running = environment?.serverConfig?.observability;
  const [checks, setChecks] = useState<Partial<Record<TelemetrySignalKey, TelemetryEndpointCheck>>>(
    () =>
      Object.fromEntries(
        TELEMETRY_SIGNALS.flatMap((descriptor) => {
          const url =
            runningTelemetryOverride(running, descriptor, messages)?.url ?? saved[descriptor.key];
          return isHttpUrl(url) ? [[descriptor.key, { url, result: null }]] : [];
        }),
      ),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const checkOtlpEndpoint = useAtomCommand(serverEnvironment.checkOtlpEndpoint);
  const values = { ...saved, ...draft };
  const changedSignals = TELEMETRY_SIGNALS.filter(({ key }) => values[key].trim() !== saved[key]);
  const changed = changedSignals.length > 0;

  const sendCheck = async (
    key: TelemetrySignalKey,
    signal: OtlpSignal,
    attempt: TelemetryEndpointCheck,
  ) => {
    if (!environmentId) return;
    const { url } = attempt;
    const response = await checkOtlpEndpoint({ environmentId, input: { signal, url } });
    setChecks((previous) => {
      if (previous[key] !== attempt) return previous;
      const next = { ...previous };
      if (response._tag === "Success") next[key] = { url, result: response.value };
      else delete next[key];
      return next;
    });
  };

  const checkEndpoint = (key: TelemetrySignalKey, signal: OtlpSignal, url: string) => {
    if (!isHttpUrl(url)) return;
    const attempt = { url, result: null };
    setChecks((previous) => ({ ...previous, [key]: attempt }));
    void sendCheck(key, signal, attempt);
  };

  const sendPendingChecks = useEffectEvent(() => {
    for (const { key, signal } of TELEMETRY_SIGNALS) {
      const check = checks[key];
      if (check?.result === null) void sendCheck(key, signal, check);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends pending endpoint check requests once the environment can run them
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- State changes only after the response arrives.
    if (canCheck) sendPendingChecks();
  }, [canCheck]);

  return (
    <SettingsSection title={gt`OpenTelemetry export`} id="telemetry-export">
      <form
        className="grid gap-4 px-4 py-4 sm:px-5"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!environment || saving) return;
          setSaving(true);
          setMessage(null);
          const result = await updateSettings({
            environmentId: environment.environmentId,
            input: {
              patch: {
                observability: Object.fromEntries(
                  changedSignals.map(({ key }) => [key, values[key]]),
                ),
              },
            },
          });
          setSaving(false);
          if (result._tag === "Success") {
            setDraft({});
            setMessage(gt`Saved. Restart the server to apply.`);
          }
        }}
      >
        <p className="text-xs text-muted-foreground">
          <T>
            Send traces, metrics, and logs to an OTLP HTTP receiver. Restart the server to apply.
            Environment variables override these settings.
          </T>
        </p>
        {!canEdit && (
          <p className="text-xs text-muted-foreground">
            {environment
              ? gt`This connection lacks permission to change settings on ${{ environment: environment.label }}.`
              : gt`This connection lacks permission to change settings on the selected environment.`}
          </p>
        )}
        {TELEMETRY_SIGNALS.map((descriptor) => {
          const { key, label, signal } = descriptor;
          const override = runningTelemetryOverride(running, descriptor, messages);
          const url = override?.url ?? values[key].trim();
          const check = canCheck ? telemetryEndpointStatus(url, checks[key], messages) : null;
          const status = override
            ? {
                label: check ? `${override.label} · ${check.label}` : override.label,
                tone: check?.tone ?? ("neutral" as const),
              }
            : check;
          return (
            <div key={key} className="grid gap-1.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-1.5">
                  {status && <ConnectionStatusDot dotClassName={STATUS_DOTS[status.tone]} />}
                  <Label htmlFor={key}>{messages(label)}</Label>
                </div>
                {status && <span className="text-xs text-muted-foreground">{status.label}</span>}
              </div>
              <div className="flex gap-2">
                <Input
                  id={key}
                  size="sm"
                  type="url"
                  pattern="[Hh][Tt][Tt][Pp][Ss]?://.*"
                  title={gt`Enter an HTTP or HTTPS endpoint, or leave empty to disable export.`}
                  placeholder={`http://localhost:4318/v1/${signal}`}
                  value={values[key]}
                  disabled={saving || !canEdit}
                  onChange={(event) => {
                    const value = event.target.value;
                    // Clear restored drafts so later saves cannot overwrite another client's changes.
                    setDraft((previous) => {
                      const next = { ...previous, [key]: value };
                      if (value.trim() === saved[key]) delete next[key];
                      return next;
                    });
                    setMessage(null);
                  }}
                />
                {canCheck && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={
                      !isHttpUrl(url) || (checks[key]?.url === url && checks[key].result === null)
                    }
                    onClick={() => void checkEndpoint(key, signal, url)}
                  >
                    <T>Test</T>
                  </Button>
                )}
              </div>
              {(saved[key] !== (running?.[key] ?? "") || override?.variable) && (
                <p className="break-all text-xs text-muted-foreground">
                  {override?.variable ? (
                    running?.[key] ? (
                      <T>
                        Running: <Var>{running[key]}</Var> from{" "}
                        <code className="font-mono">
                          <Var>{override.variable}</Var>
                        </code>
                      </T>
                    ) : (
                      <T>
                        Running: Disabled from{" "}
                        <code className="font-mono">
                          <Var>{override.variable}</Var>
                        </code>
                      </T>
                    )
                  ) : running?.[key] ? (
                    gt`Running: ${{ url: running[key] }}`
                  ) : (
                    gt`Running: Disabled`
                  )}
                </p>
              )}
            </div>
          );
        })}
        <div className="flex items-center justify-between gap-3">
          <p role="status" className="text-xs text-muted-foreground">
            {message}
          </p>
          <div className="flex shrink-0 gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!changed || saving || !canEdit}
              onClick={() => {
                setDraft({});
                setMessage(null);
                if (!canCheck) return;
                for (const descriptor of TELEMETRY_SIGNALS) {
                  const { key, signal } = descriptor;
                  if (runningTelemetryOverride(running, descriptor, messages)) continue;
                  if (checks[key]?.url !== saved[key]) checkEndpoint(key, signal, saved[key]);
                }
              }}
            >
              <T>Discard</T>
            </Button>
            <Button type="submit" size="xs" disabled={!changed || saving || !canEdit}>
              {saving ? gt`Saving…` : gt`Save`}
            </Button>
          </div>
        </div>
      </form>
    </SettingsSection>
  );
}
