import { a2uiSummaryActionInput, summarizeA2uiSurface } from "@t3tools/client-runtime/a2ui-summary";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { A2uiSurfaceReference } from "@t3tools/shared/a2ui/reference";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { a2uiEnvironment } from "../../state/a2ui";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * An agent's A2UI surface, shown natively: its text, field values and status. A surface of
 * choices alone is answered here; one with inputs is answered on desktop or web.
 */
export function A2uiSurfaceCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly reference: A2uiSurfaceReference;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    a2uiEnvironment.surface({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, surfaceKey: props.reference.surfaceKey },
    }),
  );
  const submit = useAtomCommand(a2uiEnvironment.submitAction, { reportFailure: false });
  const [sending, setSending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const surface = query.data?.surface;
  if (surface === undefined) return null;
  // A running call may name a surface that never applied.
  if (surface === null && props.reference.pending === true) return null;
  if (
    surface === null ||
    (props.reference.pending !== true && surface.generation !== props.reference.generation)
  ) {
    return (
      <View className="mb-3 rounded-[20px] border border-dashed border-border p-4">
        <Text className="font-sans text-sm text-foreground-muted">
          {surface === null ? gt`The agent removed this form.` : gt`The agent replaced this form.`}
        </Text>
      </View>
    );
  }
  const summary = summarizeA2uiSurface({
    components: surface.components,
    // A locked surface shows what the user submitted.
    dataModel:
      surface.status === "submitted"
        ? (surface.submission?.dataModel ?? surface.dataModel)
        : surface.dataModel,
  });
  const answerable =
    surface.status === "open" &&
    !summary.hasInputs &&
    props.threadId === props.conversationThreadId;

  return (
    <View
      className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4"
      accessibilityLabel={gt`Interactive form from the agent`}
    >
      <View className="gap-1.5">
        {summary.lines.map((line, index) =>
          line.kind === "field" ? (
            // oxlint-disable-next-line react/no-array-index-key -- Lines are derived in tree order and have no ids.
            <View key={index} className="flex-row gap-2">
              <Text className="font-t3-medium text-sm text-foreground">{line.label}</Text>
              <Text className="flex-1 font-sans text-sm text-foreground-muted" selectable>
                {line.value}
              </Text>
            </View>
          ) : (
            <Text
              // oxlint-disable-next-line react/no-array-index-key -- Lines are derived in tree order and have no ids.
              key={index}
              selectable
              className={
                line.kind === "text" && !line.caption
                  ? "font-sans text-sm leading-5 text-foreground"
                  : "font-sans text-xs text-foreground-muted"
              }
            >
              {line.kind === "text" ? line.text : line.label}
            </Text>
          ),
        )}
      </View>
      {answerable && summary.actions.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {summary.actions.map((action) => (
            <Button
              key={action.key}
              label={action.label}
              size="compact"
              tone={action.primary ? "primary" : "secondary"}
              disabled={!action.enabled || sending !== null}
              loading={sending === action.key}
              onPress={async () => {
                const input = a2uiSummaryActionInput(surface, action, new Date().toISOString());
                if (input === undefined) return;
                setNotice(null);
                setSending(action.key);
                const result = await submit({ environmentId: props.environmentId, input });
                setSending(null);
                if (result._tag !== "Success") {
                  const failure = squashAtomCommandFailure(result);
                  setNotice(
                    failure instanceof Error ? failure.message : gt`Could not send your answer.`,
                  );
                } else if (result.value.outcome === "stale") {
                  setNotice(gt`The agent changed this form. Check it and send again.`);
                } else if (result.value.outcome === "already_submitted") {
                  setNotice(gt`This form was already answered.`);
                }
              }}
            />
          ))}
        </View>
      ) : null}
      <Text className="font-sans text-xs text-foreground-muted">
        {surface.status === "submitted"
          ? gt`Answer sent.`
          : answerable
            ? surface.waiting
              ? gt`The agent is waiting for your answer.`
              : null
            : gt`Answer this form in T3 Code on desktop or the web.`}
      </Text>
      {notice ? <Text className="font-sans text-xs text-foreground-muted">{notice}</Text> : null}
    </View>
  );
}
