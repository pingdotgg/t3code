import type { PluginRunMessage, PluginRunMessageReason } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useSyncExternalStore, type ReactElement } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { cn } from "../../lib/cn";
import { msUntilRelativeTimeChange, relativeTime } from "../../lib/time";
import { runMessageRowView } from "./runComposer.logic";

function FailedMessageStatus({ reason }: { readonly reason: PluginRunMessageReason | null }) {
  const gt = useGT();
  switch (reason) {
    case "busy":
      return gt("Failed · The session was busy");
    case "waiting-on-terminal":
      return gt("Failed · The session was waiting for terminal input");
    case "composer-not-empty":
      return gt("Failed · The session already had a draft");
    case "operation-in-progress":
      return gt("Failed · Another operation was in progress");
    case "role-unbound":
      return gt("Failed · The recipient has no session");
    case "unsettled-send":
      return gt("Failed · An earlier send is still pending");
    case "ambiguous":
      return gt("Failed · The target session could not be identified");
    case "target-missing":
      return gt("Failed · The session could not be found");
    case "terminal-unavailable":
      return gt("Failed · The session's terminal was unavailable");
    case "tool-missing":
      return gt("Failed · The tool for sending messages is missing");
    case "not-confirmed":
      return gt("Failed · The session did not confirm delivery");
    case "refused":
      return gt("Failed · The session refused the message");
    case "dp-missing":
      return gt("Failed · Dispatch is missing from this environment");
    case "dp-incompatible":
      return gt("Failed · This version of Dispatch cannot send messages");
    case "dp-failed":
      return gt("Failed · Dispatch could not send the message");
    case "run-closed":
      return gt("Failed · This run is closed");
    case null:
      return gt("Failed to send");
  }
}

function StuckMessageStatus({ timestamp }: { readonly timestamp: string }) {
  const gt = useGT();
  const subscribe = (onChange: () => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delay = msUntilRelativeTimeChange(timestamp);
      if (delay === null) return;
      timer = setTimeout(() => {
        onChange();
        schedule();
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  };
  const snapshot = () => relativeTime(timestamp);
  const elapsed = useSyncExternalStore(subscribe, snapshot, snapshot);
  return gt("Stuck · not delivered after {elapsed}", { elapsed });
}

function RunMessageStatus({ view }: { readonly view: ReturnType<typeof runMessageRowView> }) {
  const gt = useGT();
  switch (view.status) {
    case "queued":
      return view.idleRecipient === "driver"
        ? gt("Queued · sends when the driver is idle")
        : gt("Queued · sends when the supervisor is idle");
    case "sending":
      return gt("Sending");
    case "unconfirmed":
      return gt("Unconfirmed · may not have arrived");
    case "failed":
      return <FailedMessageStatus reason={view.reason} />;
    case "stuck":
      return view.stuckSince === null ? (
        gt("Stuck")
      ) : (
        <StuckMessageStatus timestamp={view.stuckSince} />
      );
    case "delivered":
    case "cancelled":
      return null;
  }
}

export function RunMessageRow(props: {
  readonly message: PluginRunMessage;
  readonly onRetry: () => void;
  readonly onCancel: () => void;
}): ReactElement {
  const gt = useGT();
  const view = runMessageRowView(props.message);
  const danger = view.status === "stuck" || view.status === "failed";
  return (
    <View
      className={cn(
        "gap-1.5 rounded-2xl border px-3 py-2.5",
        danger ? "border-danger-border bg-danger" : "border-border bg-card",
      )}
    >
      {props.message.text.length > 0 ? (
        <Text className="text-sm" numberOfLines={1} ellipsizeMode="tail">
          {props.message.text}
        </Text>
      ) : null}
      <Text
        className={cn(
          "text-xs",
          danger
            ? "text-danger-foreground"
            : view.status === "unconfirmed"
              ? "text-warning-foreground"
              : "text-foreground-muted",
        )}
      >
        <RunMessageStatus view={view} />
      </Text>
      {view.wayOut === "restart-session" ? (
        <Text className="text-xs text-danger-foreground">
          {gt("Restart the session from a computer")}
        </Text>
      ) : null}
      {view.canRetry || view.canCancel ? (
        <View className="flex-row flex-wrap justify-end gap-2">
          {view.canCancel ? (
            <Button label={gt("Cancel")} size="compact" onPress={props.onCancel} />
          ) : null}
          {view.canRetry ? (
            <Button label={gt("Send again")} size="compact" onPress={props.onRetry} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
