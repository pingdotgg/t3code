import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, WebPushNotificationKind } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, Var } from "gt-react";
import { SmartphoneIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useServerConfigs } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  currentPushEndpoint,
  deviceLabel,
  subscribeThisDevice,
  unsubscribeThisDevice,
  webPushSupport,
} from "../../webPush";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const ALL_KINDS: ReadonlyArray<WebPushNotificationKind> = ["input", "completion"];

/** A failed command's message for the row, or null when it succeeded or was cancelled. */
function commandError(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
}

/** One row per environment that pushes, since each subscribes this browser on its own. */
export function WebPushSettings() {
  const serverConfigs = useServerConfigs();
  const { environments } = useEnvironments();
  const pushing = environments.filter(
    (environment) =>
      serverConfigs.get(environment.environmentId)?.environment.capabilities.webPush === true,
  );
  return pushing.map((environment) => (
    <WebPushEnvironmentRow
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={pushing.length > 1 ? environment.label : null}
    />
  ));
}

function WebPushEnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const canSubscribe = useAtomValue(
    serverEnvironment.webPushSubscribe.permissionAtom(props.environmentId),
  );
  return canSubscribe ? <WebPushEnvironmentControl {...props} /> : null;
}

function WebPushEnvironmentControl({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const query = useEnvironmentQuery(
    serverEnvironment.webPushSubscriptions({ environmentId, input: {} }),
  );
  const getPublicKey = useAtomCommand(serverEnvironment.webPushPublicKey);
  const subscribe = useAtomCommand(serverEnvironment.webPushSubscribe);
  const unsubscribe = useAtomCommand(serverEnvironment.webPushUnsubscribe);
  const [support, setSupport] = useState(webPushSupport);
  // undefined while the browser's own subscription is being read.
  const [endpoint, setEndpoint] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the browser's push subscription, which lives outside React
  useEffect(() => {
    let live = true;
    void settlePromise(() => currentPushEndpoint(environmentId)).then((result) => {
      if (!live) return;
      if (result._tag === "Success") {
        setEndpoint(result.value);
        return;
      }
      setEndpoint(null);
      setRowError(String(result.cause));
    });
    return () => {
      live = false;
    };
  }, [environmentId]);

  const subscription =
    endpoint == null
      ? undefined
      : query.data?.subscriptions.find((candidate) => candidate.endpoint === endpoint);
  const kinds = subscription?.kinds ?? ALL_KINDS;
  const reading = endpoint === undefined || (query.data === null && query.error === null);
  const on = subscription !== undefined;

  const turnOn = async (nextKinds: ReadonlyArray<WebPushNotificationKind>) => {
    setBusy(true);
    setRowError(null);
    const key = await getPublicKey({ environmentId, input: {} });
    if (key._tag === "Failure") {
      setRowError(commandError(key));
      setBusy(false);
      return;
    }
    const device = await settlePromise(() =>
      subscribeThisDevice(environmentId, key.value.publicKey),
    );
    setSupport(webPushSupport());
    if (device._tag === "Failure") setRowError(String(device.cause));
    else if (device.value !== null) {
      const saved = await subscribe({
        environmentId,
        input: { ...device.value, label: deviceLabel(), kinds: nextKinds },
      });
      if (saved._tag === "Success") setEndpoint(device.value.endpoint);
      else {
        setRowError(commandError(saved));
        // A browser subscription the server refused would never be pushed to.
        if (!on) await settlePromise(() => unsubscribeThisDevice(environmentId));
      }
    }
    setBusy(false);
  };

  const turnOff = async () => {
    setBusy(true);
    setRowError(null);
    const dropped = await settlePromise(() => unsubscribeThisDevice(environmentId));
    if (dropped._tag === "Failure") setRowError(String(dropped.cause));
    const target = dropped._tag === "Success" ? (dropped.value ?? endpoint) : endpoint;
    if (target) {
      const removed = await unsubscribe({ environmentId, input: { endpoint: target } });
      const error = commandError(removed);
      if (error !== null) setRowError(error);
    }
    // While the browser still holds its subscription, the row keeps tracking it.
    if (dropped._tag === "Success") setEndpoint(null);
    setBusy(false);
  };

  const otherDevices =
    endpoint === undefined
      ? []
      : (query.data?.subscriptions ?? []).filter((candidate) => candidate.endpoint !== endpoint);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const removeDevice = async (target: string) => {
    setRemoving((current) => new Set(current).add(target));
    await unsubscribe({ environmentId, input: { endpoint: target } });
    setRemoving((current) => {
      const next = new Set(current);
      next.delete(target);
      return next;
    });
  };

  const lastFailed =
    subscription?.lastErrorAt != null &&
    (subscription.lastSuccessAt === null || subscription.lastErrorAt > subscription.lastSuccessAt);
  const status =
    support === "unsupported" ? (
      gt`Not supported in this browser.`
    ) : support === "denied" ? (
      gt`Notifications are blocked for this site in the browser's settings.`
    ) : rowError !== null ? (
      rowError
    ) : query.error !== null ? (
      query.error
    ) : lastFailed ? (
      <T>
        Last push failed: <Var>{subscription.lastError}</Var>
      </T>
    ) : null;

  return (
    <SettingsRow
      {...searchableSetting("push-notifications")}
      title={label === null ? gt`Push to this device` : gt`Push to this device from ${{ label }}`}
      description={gt`Thread alerts on this device while T3 Code is closed.`}
      status={status}
      control={
        <>
          {busy || (reading && support === "supported") ? <Spinner size="sm" tone="muted" /> : null}
          <Switch
            checked={on}
            disabled={busy || reading || support !== "supported"}
            onCheckedChange={(checked) => void (checked ? turnOn(kinds) : turnOff())}
            aria-label={gt`Push to this device`}
          />
        </>
      }
    >
      {on ? (
        <div className="flex justify-end pb-2">
          <ToggleGroup
            multiple
            variant="outline"
            size="sm"
            aria-label={gt`Alerts to push`}
            value={[...kinds]}
            disabled={busy}
            onValueChange={(values) => {
              const next = ALL_KINDS.filter((kind) => values.includes(kind));
              if (next.length > 0) void turnOn(next);
            }}
          >
            <Toggle value="input">
              <T>Input needed</T>
            </Toggle>
            <Toggle value="completion">
              <T>Thread completed</T>
            </Toggle>
          </ToggleGroup>
        </div>
      ) : null}
      {otherDevices.length > 0 ? (
        <ul className="flex flex-col gap-1 pb-2" aria-label={gt`Other devices`}>
          {otherDevices.map((device) => (
            <li key={device.endpoint} className="flex items-center gap-2 text-xs">
              <SmartphoneIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-foreground">{device.label}</span>
              {device.lastSuccessAt !== null ? (
                <span className="shrink-0 text-muted-foreground">
                  <T>
                    Last push <RelativeTime timestamp={device.lastSuccessAt} />
                  </T>
                </span>
              ) : null}
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="destructive-outline"
                    size="icon-xs"
                    aria-label={gt`Stop pushing to ${{ label: device.label }}`}
                    disabled={removing.has(device.endpoint)}
                    onClick={() => void removeDevice(device.endpoint)}
                  />
                }
                label={gt`Stop pushing to ${{ label: device.label }}`}
              >
                <Trash2Icon className="size-3" />
              </SharedTooltipTrigger>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsRow>
  );
}
