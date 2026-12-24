import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-react-native";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

export const REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL = msg("Remove queued message");

export interface ThreadQueueRowControls {
  readonly canDismiss: boolean;
  readonly canEdit: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canSend: boolean;
  readonly dismissAccessibilityLabel: string;
  readonly displayText: string;
  readonly isEditing: boolean;
}

export function resolveThreadQueueRowControls(input: {
  readonly busy: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
  /** Something else holds the composer, such as an open question. */
  readonly editBlocked?: boolean;
  readonly isEditing?: boolean;
  /** An edit save is in flight, so switching edits would discard the saving draft. */
  readonly isSavingEdit?: boolean;
  /** A guest's message keeps the guest's words; the owner can cancel it, not rewrite it. */
  readonly isGuestMessage?: boolean;
  readonly canReorder?: boolean;
  readonly index?: number;
  readonly queuedCount?: number;
  readonly text: string;
}): ThreadQueueRowControls {
  const mutationEnabled = !input.busy;
  const isEditing = input.isEditing === true;

  return {
    canMoveDown:
      mutationEnabled &&
      input.canReorder === true &&
      (input.index ?? 0) < (input.queuedCount ?? 0) - 1,
    canMoveUp: mutationEnabled && input.canReorder === true && (input.index ?? 0) > 0,
    canDismiss: !input.busy,
    // Re-opening the row already in the composer would reload it and throw
    // away whatever has been typed since.
    canEdit:
      mutationEnabled &&
      !isEditing &&
      input.isSavingEdit !== true &&
      input.isGuestMessage !== true &&
      input.editBlocked !== true,
    canSend: mutationEnabled && (input.canPromoteToSteer || input.canSendNow) && !isEditing,
    dismissAccessibilityLabel: REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
    // Editing and sending keep the original text so quoted citations stay linked.
    displayText: isAttachmentOnlyBootstrapPrompt(input.text)
      ? ""
      : assistantCitationsToPlainText(
          composerFileLinksToPlainText(
            replaceComposerContextReferences(input.text, (reference) => reference.label),
          ),
        ).trim(),
    isEditing,
  };
}

export function buildCancelQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      threadId: input.threadId,
    },
  };
}
export function resolveQueueDragBeforeRunId(
  rows: ReadonlyArray<{ id: RunId; y?: number; height?: number }>,
  runId: RunId,
  translationY: number,
): RunId | null | undefined {
  const sourceIndex = rows.findIndex((row) => row.id === runId);
  const source = rows[sourceIndex];
  if (!source || rows.some((row) => row.y === undefined || row.height === undefined)) return;
  const center = source.y! + source.height! / 2 + translationY;
  const remaining = rows.filter((row) => row.id !== runId);
  return remaining.find((row) => center < row.y! + row.height! / 2)?.id ?? null;
}

export function resolveQueueDropBeforeRunId(
  rows: ReadonlyArray<{ id: RunId; y?: number; height?: number }>,
  runId: RunId,
  translationY: number,
): RunId | null | undefined {
  const before = resolveQueueDragBeforeRunId(rows, runId, translationY);
  if (before === undefined) return;
  const sourceIndex = rows.findIndex((row) => row.id === runId);
  return before === (rows[sourceIndex + 1]?.id ?? null) ? undefined : before;
}
