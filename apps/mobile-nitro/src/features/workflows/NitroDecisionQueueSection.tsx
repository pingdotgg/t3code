import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { approvalPlainText } from "@t3tools/client-runtime/state/thread-requests";
import type {
  DecisionItem,
  DecisionItemId,
  DecisionResolution,
} from "@t3tools/contracts/decisionQueue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { decisionQueueEnvironment } from "../../state/decisionQueue.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";

export function NitroDecisionQueueSection(props: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}) {
  if (props.environments.length === 0) return null;
  return (
    <View
      layout={{
        flexDirection: "column",
        gap: 10,
        paddingLeft: 20,
        paddingRight: 20,
        paddingTop: 10,
      }}
    >
      {props.environments.map((environment) => (
        <NitroEnvironmentDecisionQueueGuard
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={props.environments.length > 1 ? environment.label : null}
        />
      ))}
    </View>
  );
}

function NitroEnvironmentDecisionQueueGuard(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  return canRead ? <NitroEnvironmentDecisionQueueList {...props} /> : null;
}

function NitroEnvironmentDecisionQueueList(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const result = AsyncResult.getOrElse(
    useAtomValue(
      decisionQueueEnvironment.decisions({
        environmentId: props.environmentId,
        input: {},
      }),
    ),
    () => null,
  );
  const [busyId, setBusyId] = useState<DecisionItemId | null>(null);
  const pending = (result?.decisions ?? []).filter((item) => item.status === "pending");
  if (pending.length === 0) return null;

  async function resolve(item: DecisionItem, resolution: DecisionResolution) {
    setBusyId(item.id);
    const result = await runAtomCommand(appAtomRegistry, decisionQueueEnvironment.resolve, {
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
      alert(item.summary, error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <View layout={{ flexDirection: "column", gap: 8 }}>
      <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
        {props.label
          ? `${m(msg("Decision Queue"))} · ${props.label} · ${pending.length}`
          : `${m(msg("Decision Queue"))} · ${pending.length}`}
      </Text>
      {pending.map((item) => {
        const isBusy = busyId === item.id;
        return (
          <View
            key={item.id}
            layout={{ flexDirection: "column", gap: 6, padding: 12 }}
            style={{ background: theme.card, cornerRadius: 12 }}
          >
            <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
              {item.summary}
            </Text>
            <Text fontSize={12} color={theme.muted} numberOfLines={0}>
              {`${item.actorAgent} · ${item.targetLabel} · ${item.proposedAction}`}
            </Text>
            {item.payloadPreview ? (
              <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
                {approvalPlainText(item.payloadPreview)}
              </Text>
            ) : null}
            {item.privateContent ? (
              <Text fontSize={12} color={theme.muted} numberOfLines={4}>
                {item.privateContent}
              </Text>
            ) : null}
            <View layout={{ flexDirection: "row", gap: 8, paddingTop: 4 }}>
              <Button
                label={m(msg("Approve"))}
                tone="primary"
                compact
                disabled={isBusy}
                onPress={() => void resolve(item, "approved")}
              />
              <Button
                label={m(msg("Decline"))}
                tone="secondary"
                compact
                disabled={isBusy}
                onPress={() => void resolve(item, "declined")}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}
