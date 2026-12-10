import { useAtomValue } from "@effect/atom-react";
import {
  resolveOverviewSubagentStopTarget,
  type OverviewSubagentStopTarget,
} from "@t3tools/client-runtime/state/thread-subagents";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { cn } from "../../lib/cn";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveSubagentRowPresentation } from "./threadAgentsPresentation";

export function SubagentStopButton(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent | null;
  readonly childThreadId?: ThreadId | null;
  readonly childShell?: OrchestrationV2ThreadShell | null;
  readonly active?: boolean;
  readonly stopTarget?: OverviewSubagentStopTarget | null;
  readonly label?: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const target =
    props.stopTarget !== undefined
      ? props.stopTarget
      : resolveOverviewSubagentStopTarget({
          subagent: props.subagent,
          childThreadId: props.childThreadId ?? props.subagent?.childThreadId ?? null,
          childShell: props.childShell ?? null,
          active: props.active ?? false,
        });
  const canStopWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const canInterrupt = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const [phase, setPhase] = useState<"idle" | "confirming" | "stopping">("idle");
  const { scale, smallIconSize } = useAndroidControlSizing();

  const workflow = target?.kind === "workflow";
  if (target === null || !(workflow ? canStopWorkflow : canInterrupt)) return null;

  const circleSize = Math.round(30 * scale);
  const busy = phase !== "idle";
  const stopping = phase === "stopping";
  const label =
    props.label ??
    props.subagent?.workflow?.name ??
    (props.subagent !== null
      ? resolveSubagentRowPresentation(props.subagent, false, messages).title
      : props.childShell?.title?.trim() || gt`Subagent`);
  const stop = async () => {
    setPhase("stopping");
    const result = await (
      target.kind === "workflow"
        ? stopWorkflow({ environmentId: props.environmentId, input: target.input })
        : interruptTurn({ environmentId: props.environmentId, input: target.input })
    ).finally(() => setPhase("idle"));
    if (result._tag === "Failure") {
      Dialog.alert(workflow ? gt`Could not stop workflow` : gt`Could not stop agent`);
    }
  };

  return (
    <View className={props.className}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          workflow
            ? stopping
              ? gt`Stopping workflow ${{ label }}`
              : gt`Stop workflow ${{ label }}`
            : stopping
              ? gt`Stopping agent ${{ label }}`
              : gt`Stop agent ${{ label }}`
        }
        accessibilityState={{ disabled: busy }}
        className="size-[44px] shrink-0 android:size-[48px] items-center justify-center active:opacity-70"
        disabled={busy}
        onPress={() => {
          if (busy) return;
          setPhase("confirming");
          Dialog.confirm({
            title: workflow ? gt`Stop workflow?` : gt`Stop agent?`,
            message: workflow
              ? gt`Every running agent in ${{ label }} stops.`
              : gt`Stop ${{ label }}?`,
            confirmText: gt({ context: "verb, confirm button" })`Stop`,
            destructive: true,
            onCancel: () => setPhase("idle"),
            onConfirm: () => void stop(),
          });
        }}
      >
        <View
          style={{ width: circleSize, height: circleSize }}
          className={cn(
            "items-center justify-center rounded-full",
            busy ? "bg-subtle-strong" : "bg-danger",
          )}
        >
          <SymbolView
            name="stop.fill"
            size={smallIconSize}
            weight="semibold"
            tintColorClassName={busy ? "accent-icon-subtle" : "accent-danger-foreground"}
            type="monochrome"
          />
        </View>
      </Pressable>
    </View>
  );
}
