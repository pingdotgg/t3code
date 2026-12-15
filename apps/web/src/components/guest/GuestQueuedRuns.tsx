import {
  deriveThreadQueueWorkflowState,
  type QueuedThreadRun,
} from "@t3tools/client-runtime/state/thread-workflows";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type {
  GuestAction,
  GuestShareId,
  OrchestrationV2ThreadProjection,
  RunId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { getComposerPromptLengthValidationMessage } from "../chat/composerSubmission";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

interface QueueControls {
  readonly shareId: GuestShareId;
  readonly activeRunId: RunId | null;
  readonly onAction: (action: GuestAction) => Promise<boolean>;
}

export function GuestQueuedRuns({
  projection,
  ...controls
}: QueueControls & {
  readonly projection: OrchestrationV2ThreadProjection;
}) {
  const gt = useGT();
  const m = useMessages();
  const { queuedRuns, isHeld } = deriveThreadQueueWorkflowState(projection, m);
  if (queuedRuns.length === 0) return null;
  return (
    <div className="mb-2 max-h-[25dvh] overflow-y-auto rounded-xl border border-border px-3 py-1 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-muted-foreground">
          <T>Queued messages</T>
        </span>
        <Button
          variant="ghost-muted"
          size="xs"
          onClick={() => void controls.onAction({ type: isHeld ? "queue.resume" : "queue.hold" })}
        >
          {isHeld ? gt`Resume queue` : gt`Hold queue`}
        </Button>
      </div>
      <ol>
        {queuedRuns.map((entry) => (
          <GuestQueuedRun key={entry.run.id} entry={entry} isHeld={isHeld} {...controls} />
        ))}
      </ol>
    </div>
  );
}

function GuestQueuedRun({
  entry,
  isHeld,
  shareId,
  activeRunId,
  onAction,
}: QueueControls & {
  readonly entry: QueuedThreadRun;
  readonly isHeld: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const runId = entry.run.id;
  const text = entry.message ? resolveUserMessagePresentation(entry.message).text : entry.text;
  const canEdit = entry.message?.context?.guest?.shareId === shareId;
  if (draft !== null && canEdit) {
    const problem = getComposerPromptLengthValidationMessage(draft, m, locale);
    return (
      <li className="space-y-1 py-1">
        <Textarea
          aria-label={gt`Queued message`}
          rows={2}
          value={draft}
          disabled={saving}
          onChange={(event) => setDraft(event.target.value)}
        />
        {problem ? (
          <p role="alert" className="text-destructive">
            {problem}
          </p>
        ) : null}
        <div className="flex justify-end gap-1">
          <Button variant="ghost-muted" size="xs" disabled={saving} onClick={() => setDraft(null)}>
            <T>Discard changes</T>
          </Button>
          <Button
            size="xs"
            disabled={saving || problem !== null || draft.trim() === ""}
            onClick={async () => {
              setSaving(true);
              const saved = await onAction({ type: "queued_run.edit", runId, text: draft.trim() });
              setSaving(false);
              if (saved) setDraft(null);
            }}
          >
            <T>Save</T>
          </Button>
        </div>
      </li>
    );
  }
  return (
    <li className="flex flex-wrap items-center gap-1 border-t border-border/60 py-1">
      <span className="min-w-0 flex-1 basis-24 line-clamp-2 wrap-anywhere">
        {text || entry.attachments.map((file) => file.name).join(", ")}
      </span>
      {activeRunId !== null ? (
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() =>
            void onAction({
              type: "queued_run.steer",
              queuedRunId: runId,
              targetRunId: activeRunId,
            })
          }
        >
          <T>Steer</T>
        </Button>
      ) : null}
      {activeRunId === null || isHeld ? (
        <Button
          size="xs"
          variant="ghost-muted"
          onClick={() => void onAction({ type: "queued_run.start", runId })}
        >
          <T>Start now</T>
        </Button>
      ) : null}
      {canEdit ? (
        <Button size="xs" variant="ghost-muted" onClick={() => setDraft(text)}>
          <T>Edit</T>
        </Button>
      ) : null}
      <Button
        size="xs"
        variant="ghost-muted"
        onClick={() => void onAction({ type: "queued_run.cancel", runId })}
      >
        <T>Cancel</T>
      </Button>
    </li>
  );
}
