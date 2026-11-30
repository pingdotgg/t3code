import { useAtomValue } from "@effect/atom-react";
import {
  KIN_HOST_COPY,
  kinBackUpLine,
  kinFreeSpaceLine,
  kinHostFailed,
  kinHostTroubleCardView,
  kinHostWhen,
  kinRetryLine,
} from "@t3tools/client-runtime/kin/kinHostCare";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, KinTroubleAction, KinWidget } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { AsyncResult } from "effect/reactivity";
import { memo, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useNowMinuteMs } from "../../../lib/clock";
import { useAtomCommand } from "../../../state/use-atom-command";
import { kinClient, refreshKinHost } from "../state/kinClient";

// The phone runs Kin's fixed operations and opens the agent or the connection; AI accounts and
// limits are set up on a computer, and the card says where.
const ON_PHONE: ReadonlySet<KinTroubleAction> = new Set([
  "free_space",
  "retry",
  "back_up",
  "open_agent",
  "open_connection",
  "copy_details",
]);

/** One cause's notice in the owner's chat, on the phone: the same words and taps as on web. */
export type KinHostTapDone = { readonly line: string; readonly failed: boolean } | null;

export const KinHostTroubleCard = memo(function KinHostTroubleCard(props: {
  readonly widget: Pick<KinWidget, "type" | "state" | "orgId">;
  readonly environmentId: EnvironmentId;
  /** Settings keeps a tap's result line itself: the card goes away when its trouble closes. */
  readonly onDone?: (done: KinHostTapDone) => void;
}) {
  const { widget, environmentId, onDone } = props;
  const now = useNowMinuteMs();
  const view = kinHostTroubleCardView(widget, kinHostWhen(now));
  const navigation = useNavigation();
  const canAct = useAtomValue(kinClient.hostFreeSpace.permissionAtom(environmentId));
  const freeSpace = useAtomCommand(kinClient.hostFreeSpace, { reportFailure: false });
  const backUp = useAtomCommand(kinClient.hostBackUpNow, { reportFailure: false });
  const retry = useAtomCommand(kinClient.hostRetry, { reportFailure: false });
  const [busy, setBusy] = useState<KinTroubleAction | null>(null);
  const [done, setDone] = useState<KinHostTapDone>(null);
  if (view === null) return null;

  const query = { environmentId, input: { orgId: widget.orgId } };
  const run = async <A,>(
    action: KinTroubleAction,
    command: () => Promise<AsyncResult.AsyncResult<A, unknown>>,
    line: (value: A) => string,
  ) => {
    if (busy !== null) return;
    setBusy(action);
    setDone(null);
    onDone?.(null);
    const result = await command();
    setBusy(null);
    refreshKinHost(environmentId, widget.orgId);
    const next = AsyncResult.isSuccess(result)
      ? { line: line(result.value), failed: false }
      : {
          line: kinHostFailed(
            AsyncResult.isFailure(result) ? squashAtomCommandFailure(result) : null,
          ),
          failed: true,
        };
    if (onDone === undefined) setDone(next);
    else onDone(next);
  };
  const tap = (action: KinTroubleAction) => {
    if (action === "free_space") void run(action, () => freeSpace(query), kinFreeSpaceLine);
    else if (action === "retry") void run(action, () => retry(query), kinRetryLine);
    else if (action === "back_up") void run(action, () => backUp(query), kinBackUpLine);
    else if (action === "open_agent" && view.agentId !== null)
      navigation.navigate("KinLead", {
        environmentId,
        orgId: widget.orgId,
        agentId: view.agentId,
      });
    else if (action === "open_connection") {
      const params = { environmentId, orgId: widget.orgId };
      // The list sits under the connection, so Back (or a removed one) leaves the person on it.
      navigation.navigate("KinConnections", params);
      if (view.connectionId !== null)
        navigation.navigate("KinConnection", { ...params, connectionId: view.connectionId });
    } else if (action === "copy_details" && view.detail !== null) {
      void Clipboard.setStringAsync(view.detail);
      setDone({ line: KIN_HOST_COPY.copied, failed: false });
    }
  };
  const actions = canAct ? view.actions.filter((action) => ON_PHONE.has(action.action)) : [];

  return (
    <View
      accessibilityLabel={view.accessibilityLabel}
      className="gap-2 rounded-[20px] border border-border bg-card-alt px-4 py-3"
    >
      <Text textRole="caption" className="font-t3-medium text-foreground-muted">
        {view.title}
      </Text>
      <Text
        textRole="footnote"
        className={view.closed ? "text-foreground-muted" : "text-foreground"}
      >
        {view.what}
      </Text>
      {view.line === null ? null : (
        <Text
          textRole="footnote"
          className={view.closed ? "font-t3-medium text-foreground" : "text-foreground-muted"}
        >
          {view.line}
        </Text>
      )}
      {view.signInElsewhere === null ? null : (
        <Text textRole="footnote" className="text-foreground">
          {view.signInElsewhere}
        </Text>
      )}
      {view.detail === null ? null : (
        <Text textRole="caption" selectable className="text-foreground-muted">
          {`${KIN_HOST_COPY.details}: ${view.detail}`}
        </Text>
      )}
      {/* Once the trouble closes, the card's own line says how it ended. */}
      {done === null || view.closed ? null : (
        <Text
          textRole="caption"
          accessibilityRole={done.failed ? "alert" : undefined}
          accessibilityLiveRegion="polite"
          className={
            done.failed ? "font-t3-medium text-danger-foreground" : "text-foreground-muted"
          }
        >
          {done.line}
        </Text>
      )}
      {actions.length === 0 ? null : (
        <View className="flex-row flex-wrap gap-2 pt-1">
          {actions.map((action, index) => (
            <Button
              key={action.action}
              size="compact"
              tone={index === 0 ? "primary" : "outline"}
              label={action.label}
              loading={busy === action.action}
              disabled={busy !== null}
              onPress={() => tap(action.action)}
            />
          ))}
        </View>
      )}
    </View>
  );
});
