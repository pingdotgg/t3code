import type {
  DecisionItem,
  DecisionItemId,
  DecisionResolution,
} from "@t3tools/contracts/decisionQueue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { approvalPlainText } from "@t3tools/client-runtime/state/thread-requests";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { decisionQueueEnvironment } from "../../state/decisionQueue";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

export function MobileDecisionQueueSection(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  if (props.environments.length === 0) return null;
  return (
    <View className="gap-3 px-5 pt-3">
      {props.environments.map((environment) => (
        <EnvironmentDecisionQueueGuard
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={props.environments.length > 1 ? environment.label : null}
        />
      ))}
    </View>
  );
}

function EnvironmentDecisionQueueGuard(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  return canRead ? <EnvironmentDecisionQueueList {...props} /> : null;
}

function EnvironmentDecisionQueueList(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const result = AsyncResult.getOrElse(
    useAtomValue(
      decisionQueueEnvironment.decisions({
        environmentId: props.environmentId,
        input: {},
      }),
    ),
    () => null,
  );
  const resolveCommand = useAtomCommand(decisionQueueEnvironment.resolve, {
    label: "resolve decision",
  });
  const [busyId, setBusyId] = useState<DecisionItemId | null>(null);
  const pending = (result?.decisions ?? []).filter((item) => item.status === "pending");
  if (pending.length === 0) return null;

  async function resolve(item: DecisionItem, resolution: DecisionResolution) {
    setBusyId(item.id);
    const result = await resolveCommand({
      environmentId: props.environmentId,
      input: {
        decisionId: item.id,
        resolution,
        expectedPayloadHash: item.payloadHash,
      },
    });
    setBusyId(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(item.summary, error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <View className="gap-2">
      <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {props.label
          ? gt`Decision Queue · ${{ label: props.label }} · ${{ count: pending.length }}`
          : gt`Decision Queue · ${{ count: pending.length }}`}
      </Text>
      {pending.map((item) => {
        const isBusy = busyId === item.id;
        return (
          <View key={item.id} className="gap-2 rounded-xl border border-border bg-card p-3">
            <Text className="text-sm font-semibold text-foreground">{item.summary}</Text>
            <Text className="text-xs text-muted-foreground">
              {item.actorAgent} · {item.targetLabel} · {item.proposedAction}
            </Text>
            {item.payloadPreview ? (
              <Text className="text-xs text-foreground">
                {approvalPlainText(item.payloadPreview)}
              </Text>
            ) : null}
            {item.privateContent ? (
              <Text className="text-xs text-muted-foreground" numberOfLines={4}>
                {item.privateContent}
              </Text>
            ) : null}
            <View className="flex-row gap-2 pt-1">
              <Pressable
                disabled={isBusy}
                onPress={() => void resolve(item, "approved")}
                className="flex-1 items-center rounded-lg bg-primary px-3 py-2"
              >
                <Text className="text-xs font-semibold text-primary-foreground">{gt`Approve`}</Text>
              </Pressable>
              <Pressable
                disabled={isBusy}
                onPress={() => void resolve(item, "declined")}
                className="flex-1 items-center rounded-lg border border-border px-3 py-2"
              >
                <Text className="text-xs font-semibold text-foreground">{gt`Decline`}</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
    </View>
  );
}
