import {
  mergeUsageDetection,
  usageDetectionView,
  usagePortFeedback,
  usageCommandError,
  readUsageDetection,
  supportsUsageDetection,
} from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, UsageHubDetection } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { usageSourceAtoms } from "./state";

export function DetectedUsageSources({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canAdd = useAtomValue(usageSourceAtoms.addDetected.permissionAtom(environmentId));
  const ownSignIn = useEnvironmentSettings(
    environmentId,
    (settings) => settings.mtalkUsageOwnAgySignIn,
  );
  const sources = useEnvironmentSettings(environmentId, (settings) => settings.usageLimitSources);
  const update = useUpdateEnvironmentSettings(environmentId);
  const detect = useAtomCommand(usageSourceAtoms.detect, { reportFailure: false });
  const add = useAtomCommand(usageSourceAtoms.addDetected, { reportFailure: false });
  const [found, setFound] = useState<UsageHubDetection | null>(null);
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; sourceIds: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addError, setAddError] = useState<{ port: number; message: string } | null>(null);
  const supported = supportsUsageDetection(config);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- query the chosen server's local listeners when its detection capability becomes available
  useEffect(() => {
    if (readOnly || !canAdd) return;
    const controller = new AbortController();
    void readUsageDetection({ mtalkUsageDetection: supported }, () =>
      detect({ environmentId, input: {} }, { signal: controller.signal }),
    ).then((result) => {
      if (controller.signal.aborted || !result) return;
      if (result._tag === "Success") setFound(result.value);
      else setError(usageCommandError(result, m));
    });
    return () => controller.abort();
  }, [environmentId, supported, detect, readOnly, canAdd, m]);
  if (!supported || readOnly || !canAdd) return null;
  const sourceIds = Object.keys(sources).sort().join(",");
  const portMessage = feedback?.sourceIds === sourceIds ? feedback.text : null;
  const setPortMessage = (text: string | null) =>
    setFeedback(text === null ? null : { text, sourceIds });
  const view = usageDetectionView(found, sources);
  const parsedPort = Number(port);
  const validPort =
    /^\d+$/.test(port) && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536;
  const search = async () => {
    if (!validPort || busy) return;
    setBusy(true);
    const result = await detect({ environmentId, input: { port: parsedPort } });
    if (result._tag === "Success") {
      setPortMessage(usagePortFeedback(result.value, m));
      setError(null);
      setAddError(null);
      setFound(mergeUsageDetection(found, result.value, parsedPort));
    } else setPortMessage(usageCommandError(result, m));
    setBusy(false);
  };
  return (
    <>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      {view.hubs.length ? <SettingsRow title={gt`Detected on this Mac`} /> : null}
      {view.empty ? <SettingsRow title={gt`No hubs found on this Mac`} /> : null}
      {view.hubs.map((hub) => {
        return (
          <SettingsRow
            key={hub.port}
            title={hub.label}
            description={
              addError?.port === hub.port
                ? addError.message
                : hub.label !== hub.url
                  ? hub.url
                  : undefined
            }
            control={
              !readOnly && canAdd ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    const result = await add({ environmentId, input: { port: hub.port } });
                    const message = usageCommandError(result, m);
                    setAddError(message ? { port: hub.port, message } : null);
                    if (result._tag === "Success") {
                      setError(null);
                      setPortMessage(null);
                      setFound(mergeUsageDetection(found, result.value, hub.port));
                    }
                    setBusy(false);
                  }}
                >
                  <T>Add</T>
                </Button>
              ) : null
            }
          />
        );
      })}
      {!readOnly && canAdd ? (
        <SettingsRow
          title={gt`Look on another port`}
          description={portMessage ?? undefined}
          control={
            <div className="flex gap-2">
              <Input
                aria-label={gt`Loopback port`}
                inputMode="numeric"
                value={port}
                onChange={(event) => {
                  setPort(event.target.value);
                  setPortMessage(null);
                }}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!validPort || busy}
                onClick={() => void search()}
              >
                <T>Look</T>
              </Button>
            </div>
          }
        />
      ) : null}
      <SettingsRow
        title={gt`Use this Mac's own agy sign-in`}
        description={
          found?.ownAgyAvailable !== false ? undefined : gt`agy is not installed on this Mac.`
        }
        control={
          <Switch
            checked={ownSignIn}
            disabled={readOnly || !canAdd}
            onCheckedChange={(checked) => {
              update({ mtalkUsageOwnAgySignIn: checked });
              setPortMessage(null);
            }}
          />
        }
      />
    </>
  );
}
