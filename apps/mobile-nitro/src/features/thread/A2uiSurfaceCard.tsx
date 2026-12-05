import { useAtomValue } from "@effect/atom-react";
import { a2uiSummaryActionInput, summarizeA2uiSurface } from "@t3tools/client-runtime/a2ui-summary";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { A2uiSurfaceReference } from "@t3tools/shared/a2ui/reference";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { a2uiEnvironment } from "../../state/a2ui.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card, RequestNote } from "./RequestCards.tsx";

/** apps/mobile's A2uiSurfaceCard: the surface's text, values and status; choices are answered here. */
export function A2uiSurfaceCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly conversationThreadId: ThreadId;
  readonly reference: A2uiSurfaceReference;
}) {
  const m = useMessages();
  const theme = useTheme();
  const query = useAtomValue(
    a2uiEnvironment.surface({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, surfaceKey: props.reference.surfaceKey },
    }),
  );
  const [sending, setSending] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const surface = AsyncResult.isSuccess(query) ? query.value.surface : undefined;
  if (surface === undefined) return null;
  // A running call may name a surface that never applied.
  if (surface === null && props.reference.pending === true) return null;
  if (
    surface === null ||
    (props.reference.pending !== true && surface.generation !== props.reference.generation)
  ) {
    return (
      <Card>
        <RequestNote>
          {surface === null
            ? m(msg("The agent removed this form."))
            : m(msg("The agent replaced this form."))}
        </RequestNote>
      </Card>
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
  const status =
    surface.status === "submitted"
      ? m(msg("Answer sent."))
      : !answerable
        ? m(msg("Answer this form in T3 Code on desktop or the web."))
        : surface.waiting
          ? m(msg("The agent is waiting for your answer."))
          : null;

  return (
    <Card>
      <View layout={{ gap: 6 }}>
        {summary.lines.map((line, index) =>
          line.kind === "field" ? (
            // oxlint-disable-next-line react/no-array-index-key -- Lines are derived in tree order and have no ids.
            <View key={index} layout={{ flexDirection: "row", gap: 8 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                {line.label}
              </Text>
              <Text fontSize={14} color={theme.muted} layout={{ flex: 1 }}>
                {line.value}
              </Text>
            </View>
          ) : (
            <Text
              // oxlint-disable-next-line react/no-array-index-key -- Lines are derived in tree order and have no ids.
              key={index}
              fontSize={line.kind === "text" && !line.caption ? 14 : 12}
              lineHeight={line.kind === "text" && !line.caption ? 20 : 17}
              color={line.kind === "text" && !line.caption ? theme.foreground : theme.muted}
            >
              {line.kind === "text" ? line.text : line.label}
            </Text>
          ),
        )}
      </View>
      {answerable && summary.actions.length > 0 ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {summary.actions.map((action) => (
            <Button
              key={action.key}
              label={action.label}
              compact
              tone={action.primary ? "primary" : "secondary"}
              disabled={!action.enabled || sending !== null}
              onPress={async () => {
                const input = a2uiSummaryActionInput(surface, action, new Date().toISOString());
                if (input === undefined) return;
                setNotice(null);
                setSending(action.key);
                const result = await runAtomCommand(
                  appAtomRegistry,
                  a2uiEnvironment.submitAction,
                  { environmentId: props.environmentId, input },
                  { reportFailure: false },
                );
                setSending(null);
                if (result._tag !== "Success") {
                  const failure = squashAtomCommandFailure(result);
                  setNotice(
                    failure instanceof Error
                      ? failure.message
                      : m(msg("Could not send your answer.")),
                  );
                } else if (result.value.outcome === "stale") {
                  setNotice(m(msg("The agent changed this form. Check it and send again.")));
                } else if (result.value.outcome === "already_submitted") {
                  setNotice(m(msg("This form was already answered.")));
                }
              }}
            />
          ))}
        </View>
      ) : null}
      {status === null ? null : <RequestNote>{status}</RequestNote>}
      {notice === null ? null : <RequestNote>{notice}</RequestNote>}
    </Card>
  );
}
