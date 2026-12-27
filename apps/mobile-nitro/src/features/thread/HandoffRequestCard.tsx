import { useAtomValue } from "@effect/atom-react";
import {
  handoffRequestDisplay,
  type HandoffRequestItem,
} from "@t3tools/client-runtime/handoff-request";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Card, RequestError, RequestNote, RequestOutcome } from "./RequestCards.tsx";
import { ThreadHandoffForm } from "./ThreadHandoffForm.tsx";

const TITLE = msg("Move this thread");

/** An agent's ask to move its thread: the user picks the machine and moves it, or declines. */
export function HandoffRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "handoff_request") return null;
  const display = handoffRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return <PendingHandoffRequest environmentId={props.environmentId} item={item} />;
  }
  const icon =
    display.kind === "pending-elsewhere" ? "lock" : display.accepted ? "checkmark" : "minus";
  return <RequestOutcome icon={icon} label={`${m(TITLE)} · ${display.label}`} />;
}

function PendingHandoffRequest(props: {
  readonly environmentId: EnvironmentId;
  readonly item: HandoffRequestItem;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, item } = props;
  const mayAnswer = useAtomValue(threadHandoffEnvironment.cancel.permissionAtom(environmentId));
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decline = async () => {
    setDeclining(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.cancel,
      { environmentId, input: { threadId: item.threadId, turnItemId: item.id } },
      { reportFailure: false },
    );
    setDeclining(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : mNow(msg("Try again.")));
  };

  return (
    <Card>
      <View layout={{ gap: 4 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
          {m(msg("Move this thread to another machine?"))}
        </Text>
        <RequestNote>
          {m(
            msg(
              "It moves with its conversation and its code, uncommitted changes included. This copy becomes read-only.",
            ),
          )}
        </RequestNote>
      </View>
      <ThreadHandoffForm
        threadRef={{ environmentId, threadId: item.threadId }}
        request={item}
        declining={declining}
      >
        {(busy) => (
          <>
            {error === null ? null : <RequestError message={error} />}
            <Button
              label={m(msg("Not now"))}
              tone="text"
              fullWidth
              disabled={busy || declining || !mayAnswer}
              onPress={() => void decline()}
            />
          </>
        )}
      </ThreadHandoffForm>
    </Card>
  );
}
