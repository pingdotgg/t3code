import { normalizedUsageHubUrl } from "@t3tools/shared/mtalk/usage/sources";
import {
  readUsageDetection,
  supportsUsageDetection,
} from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, UsageHubDetection } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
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
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canAdd = useAtomValue(usageSourceAtoms.addDetected.permissionAtom(environmentId));
  const ownSignIn = useEnvironmentSettings(
    environmentId,
    (settings) => settings.mtalkUsageOwnAgySignIn,
  );
  const sources = useEnvironmentSettings(environmentId, (settings) => settings.usageLimitSources);
  const update = useUpdateEnvironmentSettings(environmentId);
  const detect = useAtomCommand(usageSourceAtoms.detect, { reportFailure: false });
  const add = useAtomCommand(usageSourceAtoms.addDetected);
  const [found, setFound] = useState<UsageHubDetection | null>(null);
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [emptyPort, setEmptyPort] = useState(false);
  const supported = supportsUsageDetection(config);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- query the chosen server's local listeners when its detection capability becomes available
  useEffect(() => {
    if (readOnly || !canAdd) return;
    const controller = new AbortController();
    void readUsageDetection({ mtalkUsageDetection: supported }, () =>
      detect({ environmentId, input: {} }, { signal: controller.signal }),
    ).then((result) => {
      if (!controller.signal.aborted && result?._tag === "Success") setFound(result.value);
    });
    return () => controller.abort();
  }, [environmentId, supported, detect, readOnly, canAdd]);
  if (!supported || !found || readOnly || !canAdd) return null;
  const parsedPort = Number(port);
  const validPort =
    /^\d+$/.test(port) && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536;
  const search = async () => {
    if (!validPort || busy) return;
    setBusy(true);
    const result = await detect({ environmentId, input: { port: parsedPort } });
    if (result._tag === "Success") {
      setEmptyPort(result.value.hubs.length === 0);
      setFound({
        ...result.value,
        hubs: [...found.hubs.filter((hub) => hub.port !== parsedPort), ...result.value.hubs],
      });
    }
    setBusy(false);
  };
  return (
    <>
      <SettingsRow
        title={gt`Detected on this Mac`}
        description={found.hubs.length === 0 ? gt`No hubs found on this Mac` : undefined}
      />
      {found.hubs
        .filter(
          (hub) =>
            !Object.values(sources).some(
              (source) =>
                source.kind === "cliproxy" &&
                normalizedUsageHubUrl(source.url) === normalizedUsageHubUrl(hub.url),
            ),
        )
        .map((hub) => {
          return (
            <SettingsRow
              key={hub.port}
              title={hub.label}
              description={hub.label !== hub.url ? hub.url : undefined}
              control={
                !readOnly && canAdd ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      await add({ environmentId, input: { port: hub.port } });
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
          description={
            emptyPort
              ? gt`No hub with a standard management key was found on that port.`
              : undefined
          }
          control={
            <div className="flex gap-2">
              <Input
                aria-label={gt`Loopback port`}
                inputMode="numeric"
                value={port}
                onChange={(event) => setPort(event.target.value)}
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
        description={found.ownAgyAvailable ? undefined : gt`agy is not installed on this Mac.`}
        control={
          <Switch
            checked={ownSignIn}
            disabled={readOnly || !canAdd}
            onCheckedChange={(checked) => update({ mtalkUsageOwnAgySignIn: checked })}
          />
        }
      />
    </>
  );
}
