import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  voiceConsentDisplay,
  voiceConsentFailureMessage,
  type VoiceConsentItem,
} from "@t3tools/client-runtime/voice-updates";
import type { EnvironmentId, OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, msg, useMessages } from "gt-react";
import { CheckIcon, LockIcon, MinusIcon, Volume2Icon } from "lucide-react";
import { useRef, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { voiceUpdatesEnvironment } from "../../state/voiceUpdates";
import { Button } from "../ui/button";
import { WorkLogRow } from "./WorkLog";

const TITLE = msg("Voice updates");

export function VoiceConsentCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VoiceConsentItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const m = useMessages();
  const display = voiceConsentDisplay(props.item, props.visibility, m);
  if (display.kind !== "pending") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "allowed"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={props.item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          display.kind === "pending-elsewhere" ? (
            <>
              {m(TITLE)} · {display.label}
            </>
          ) : (
            display.label
          )
        }
      />
    );
  }
  return <PendingVoiceConsent environmentId={props.environmentId} item={props.item} />;
}

function PendingVoiceConsent(props: {
  readonly environmentId: EnvironmentId;
  readonly item: VoiceConsentItem;
}) {
  const m = useMessages();
  const answer = useAtomCommand(voiceUpdatesEnvironment.answerConsent, {
    label: "answer voice consent",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(
    voiceUpdatesEnvironment.answerConsent.permissionAtom(props.environmentId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);

  const reply = async (choice: "allow" | "decline") => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId: props.environmentId,
      input: { threadId: props.item.threadId, turnItemId: props.item.id, answer: choice },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(voiceConsentFailureMessage(squashAtomCommandFailure(result), m));
  };
  const disabled = submitting || !canAnswer;

  return (
    <section
      data-v2-item-type={props.item.type}
      aria-label={m(TITLE)}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        <Volume2Icon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <T>Let the agent talk to you out loud in this chat?</T>
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        <p className="min-w-0 px-1 text-xs text-muted-foreground">
          <T>
            It speaks short lines on the device you used last, and always shows them as text too.
            You can turn this off again from the command palette.
          </T>
        </p>
        {error !== null ? (
          <p role="alert" className="px-1 text-xs text-destructive">
            {error}
          </p>
        ) : !canAnswer ? (
          <p className="px-1 text-xs text-muted-foreground">
            <T>Only someone who can run agents on this machine can answer it.</T>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Button type="button" disabled={disabled} onClick={() => void reply("allow")}>
            <T>Allow</T>
          </Button>
          <Button
            type="button"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => void reply("decline")}
          >
            <T>Not now</T>
          </Button>
        </div>
      </div>
    </section>
  );
}
