import { useStableCallback } from "../../hooks/useStableCallback";
import { Spinner } from "../../components/ui/spinner";
import {
  mergeUsageDetection,
  usageOwnershipNotices,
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
  const [running, setRunning] = useState<readonly string[]>([]);
  const start = (action: string) => setRunning((previous) => [...previous, action]);
  const finish = (action: string) =>
    setRunning((previous) => previous.filter((entry) => entry !== action));
  const [completedScanKey, setCompletedScanKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    text: string;
    sourceIds: string;
    error: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [addError, setAddError] = useState<{ port: number; message: string } | null>(null);
  const supported = supportsUsageDetection(config);
  const sourceIds = Object.keys(sources).sort().join(",");
  const commandError = useStableCallback((result: Parameters<typeof usageCommandError>[0]) =>
    usageCommandError(result, m),
  );
  const scanKey = JSON.stringify([environmentId, sourceIds]);
  const scanning = supported && !readOnly && canAdd && completedScanKey !== scanKey;
  const looking = running.includes("look");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- query the chosen server's local listeners on mount and when its configured source list changes
  useEffect(() => {
    if (readOnly || !canAdd || !supported) return;
    const controller = new AbortController();
    void readUsageDetection({ mtalkUsageDetection: supported }, () =>
      detect({ environmentId, input: {} }, { signal: controller.signal }),
    ).then((result) => {
      if (controller.signal.aborted || !result) return;
      setCompletedScanKey(scanKey);
      if (result._tag === "Success") {
        setFound((previous) => mergeUsageDetection(previous, result.value));
        setError(null);
      } else setError(commandError(result));
    });
    return () => controller.abort();
  }, [environmentId, supported, detect, readOnly, canAdd, scanKey, commandError]);
  if (!supported || readOnly || !canAdd) return null;
  const portMessage = feedback?.sourceIds === sourceIds ? feedback.text : null;
  const setPortMessage = (text: string | null, error = false) =>
    setFeedback(text === null ? null : { text, sourceIds, error });
  const view = usageDetectionView(found, sources);
  const ownershipNotices = usageOwnershipNotices(found, m);
  const parsedPort = Number(port);
  const validPort =
    /^\d+$/.test(port) && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536;
  const search = async () => {
    if (!validPort || looking) return;
    start("look");
    const result = await detect({ environmentId, input: { port: parsedPort } });
    if (result._tag === "Success") {
      setPortMessage(
        result.value.ownershipUnverifiedPorts?.length ? null : usagePortFeedback(result.value, m),
      );
      setError(null);
      setAddError(null);
      setFound((previous) => mergeUsageDetection(previous, result.value, parsedPort));
    } else setPortMessage(usageCommandError(result, m), true);
    finish("look");
  };
  return (
    <>
      {scanning ? <SettingsRow aria-hidden title={<T>Looking for hubs…</T>} /> : null}
      {ownershipNotices.map((notice) => (
        <p key={notice.port} role="alert" className="text-xs text-destructive">
          {notice.message}
        </p>
      ))}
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
              <>
                {hub.label !== hub.url ? hub.url : null}
                {addError?.port === hub.port ? (
                  <span role="alert" className="block text-xs text-destructive">
                    {addError.message}
                  </span>
                ) : null}
              </>
            }
            control={
              !readOnly && canAdd ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={running.includes(`add:${hub.port}`)}
                  aria-busy={running.includes(`add:${hub.port}`)}
                  onClick={async () => {
                    start(`add:${hub.port}`);
                    const result = await add({ environmentId, input: { port: hub.port } });
                    const message = usageCommandError(result, m);
                    setAddError(message ? { port: hub.port, message } : null);
                    if (result._tag === "Success") {
                      setError(null);
                      setPortMessage(null);
                      setFound((previous) => mergeUsageDetection(previous, result.value, hub.port));
                    }
                    finish(`add:${hub.port}`);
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
          description={
            portMessage ? (
              <span
                role={feedback?.error ? "alert" : "status"}
                className={feedback?.error ? "text-destructive" : undefined}
              >
                {portMessage}
              </span>
            ) : undefined
          }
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
                aria-busy={looking}
                disabled={!validPort || looking}
                onClick={() => void search()}
              >
                {looking ? <Spinner /> : null}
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
            disabled={readOnly || !canAdd || running.includes("agy")}
            onCheckedChange={(checked) => {
              start("agy");
              update(
                { mtalkUsageOwnAgySignIn: checked },
                { onSaved: () => finish("agy"), onFailed: () => finish("agy") },
              );
              setPortMessage(null);
            }}
          />
        }
      />
      {/* Always mounted and last, so the card's first-row border rule never sees it. */}
      <p role="status" className="sr-only">
        {scanning ? <T>Looking for hubs…</T> : null}
      </p>
    </>
  );
}
