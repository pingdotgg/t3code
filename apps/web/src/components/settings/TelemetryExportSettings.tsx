import { useAtomValue } from "@effect/atom-react";
import {
  resolveEnvironmentMachineKind,
  type OtlpEndpointCheckResult,
  type OtlpSignal,
  type ServerObservability,
} from "@t3tools/contracts/server";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { mSource, msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { useEnvironments } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { MachineScope, SettingsScopeProvider, useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings } from "./useScopedSettings";
import { SettingsSection } from "./settingsLayout";
import type { SettingsScopeSearch } from "./settingsScope";
import { SettingsEnvironmentPicker } from "./SettingsScopeSentence";
import { SettingsNote } from "./SettingsNote";

const SIGNALS = [
  {
    key: "otlpTracesUrl",
    sourceKey: "otlpTracesSource",
    variableKey: "otlpTracesVariable",
    label: msg("Traces endpoint"),
    signal: "traces",
  },
  {
    key: "otlpMetricsUrl",
    sourceKey: "otlpMetricsSource",
    variableKey: "otlpMetricsVariable",
    label: msg("Metrics endpoint"),
    signal: "metrics",
  },
  {
    key: "otlpLogsUrl",
    sourceKey: "otlpLogsSource",
    variableKey: "otlpLogsVariable",
    label: msg("Logs endpoint"),
    signal: "logs",
  },
] as const;

type SignalDescriptor = (typeof SIGNALS)[number];
type SignalKey = SignalDescriptor["key"];

const OVERRIDE_LABELS = {
  environment: msg("Set by environment"),
  bootstrap: msg("Set by desktop"),
} as const;

function runningOverride(
  running: ServerObservability | undefined,
  { key, sourceKey, variableKey }: SignalDescriptor,
  resolve: MessageResolver = mSource,
) {
  const url = running?.[key];
  const source = running?.[sourceKey];
  if (url === undefined || (source !== "environment" && source !== "bootstrap")) return undefined;
  return { url, label: resolve(OVERRIDE_LABELS[source]), variable: running?.[variableKey] };
}

type EndpointCheck = { readonly url: string; readonly result: OtlpEndpointCheckResult | null };

const isHttpUrl = (url: string) => /^https?:\/\/./i.test(url);

function endpointStatus(
  url: string,
  check: EndpointCheck | undefined,
  resolve: MessageResolver = mSource,
) {
  if (url === "") {
    return {
      label: resolve(msg({ context: "export disabled" })`Off`),
      dot: "bg-muted-foreground",
    };
  }
  if (check?.url !== url) {
    return { label: resolve(msg("Not checked")), dot: "bg-muted-foreground" };
  }
  const { result } = check;
  if (result === null) return { label: resolve(msg("Checking…")), dot: "bg-warning" };
  switch (result._tag) {
    case "Accepted":
      return {
        label: resolve(msg`Connected, ${{ ms: Math.round(result.latencyMs) }} ms`),
        dot: "bg-success",
      };
    case "Rejected":
      return {
        label: resolve(msg`Rejected, HTTP ${{ status: result.status }}`),
        dot: "bg-destructive",
      };
    case "Unreachable":
      return {
        label: result.timedOut ? resolve(msg("Timed out")) : resolve(msg("Unreachable")),
        dot: "bg-destructive",
      };
  }
}

/** Each environment's exports. The section picks its own environments, since its page has none. */
export function TelemetryExportSettings() {
  const [search, setSearch] = useState<SettingsScopeSearch>({});
  return (
    <SettingsScopeProvider search={search} onChange={setSearch}>
      <TelemetryExportSection />
    </SettingsScopeProvider>
  );
}

function TelemetryExportSection() {
  const gt = useGT();
  const { environments: machines } = useEnvironments();
  const { connectedEnvironments } = useSettingsScope();
  if (connectedEnvironments.length === 0) return null;
  const several = connectedEnvironments.length > 1;
  const count = connectedEnvironments.reduce(
    (total, { serverConfig }) =>
      total + SIGNALS.filter(({ key }) => serverConfig?.observability?.[key]).length,
    0,
  );
  const total = SIGNALS.length * connectedEnvironments.length;
  return (
    <SettingsSection
      id="telemetry-export"
      title={gt`OpenTelemetry export`}
      collapsible
      summary={
        count === 0 ? gt({ context: "export disabled" })`Off` : gt`${{ count }} of ${{ total }} on`
      }
      headerAction={<SettingsEnvironmentPicker />}
    >
      {connectedEnvironments.map((environment) => (
        <MachineScope key={environment.environmentId} environmentId={environment.environmentId}>
          <div>
            {several ? (
              <h3 className="flex items-center gap-2 pt-4 text-sm font-medium">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                  className="size-4 text-muted-foreground"
                />
                {settingsScopeEnvironmentLabel(environment, machines)}
              </h3>
            ) : null}
            <TelemetryExportForm />
          </div>
        </MachineScope>
      ))}
    </SettingsSection>
  );
}

function TelemetryExportForm() {
  const fieldId = useId();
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
  const [checks, setChecks] = useState<Partial<Record<SignalKey, EndpointCheck>>>(() =>
    Object.fromEntries(
      SIGNALS.flatMap((descriptor) => {
        const url = runningOverride(running, descriptor, messages)?.url ?? saved[descriptor.key];
        return isHttpUrl(url) ? [[descriptor.key, { url, result: null }]] : [];
      }),
    ),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const checkOtlpEndpoint = useAtomCommand(serverEnvironment.checkOtlpEndpoint);
  const values = { ...saved, ...draft };
  const changedSignals = SIGNALS.filter(({ key }) => values[key].trim() !== saved[key]);
  const changed = changedSignals.length > 0;

  const sendCheck = async (key: SignalKey, signal: OtlpSignal, attempt: EndpointCheck) => {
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

  const checkEndpoint = (key: SignalKey, signal: OtlpSignal, url: string) => {
    if (!isHttpUrl(url)) return;
    const attempt = { url, result: null };
    setChecks((previous) => ({ ...previous, [key]: attempt }));
    void sendCheck(key, signal, attempt);
  };

  const sendPendingChecks = useEffectEvent(() => {
    for (const { key, signal } of SIGNALS) {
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
    <form
      className="divide-y divide-border/50"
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
      <p className="max-w-2xl py-3 text-pretty text-xs text-muted-foreground">
        <T>
          Send traces, metrics, and logs to your own OTLP HTTP receiver. Changes apply after the
          server restarts. Environment variables win over these.
        </T>
      </p>
      {!canEdit && (
        <div className="py-3">
          <SettingsNote>
            {environment
              ? gt`This connection lacks permission to change settings on ${{ environment: environment.label }}.`
              : gt`This connection lacks permission to change settings on the selected environment.`}
          </SettingsNote>
        </div>
      )}
      {SIGNALS.map((descriptor) => {
        const { key, label, signal } = descriptor;
        const override = runningOverride(running, descriptor, messages);
        const url = override?.url ?? values[key].trim();
        const check = canCheck ? endpointStatus(url, checks[key], messages) : null;
        const status = override
          ? {
              label: check ? `${override.label}, ${check.label}` : override.label,
              dot: check?.dot ?? "bg-muted-foreground",
            }
          : check;
        return (
          <div
            key={key}
            className="grid gap-x-8 gap-y-2 py-3.5 sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-center"
          >
            <div className="min-w-0 space-y-1">
              <Label htmlFor={`${fieldId}-${key}`}>{messages(label)}</Label>
              {status && (
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ConnectionStatusDot dotClassName={status.dot} />
                  {status.label}
                </p>
              )}
            </div>
            <div className="flex min-w-0 gap-2">
              <Input
                id={`${fieldId}-${key}`}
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
              <p className="break-all text-xs text-muted-foreground sm:col-start-2">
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
      <div className="flex items-center justify-between gap-3 py-3">
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
        <div className="flex shrink-0 gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!changed || saving || !canEdit}
            onClick={() => {
              setDraft({});
              setMessage(null);
              if (!canCheck) return;
              for (const descriptor of SIGNALS) {
                const { key, signal } = descriptor;
                if (runningOverride(running, descriptor, messages)) continue;
                if (checks[key]?.url !== saved[key]) checkEndpoint(key, signal, saved[key]);
              }
            }}
          >
            <T>Discard</T>
          </Button>
          <Button type="submit" size="sm" disabled={!changed || saving || !canEdit}>
            {saving ? gt`Saving…` : gt`Save`}
          </Button>
        </div>
      </div>
    </form>
  );
}
