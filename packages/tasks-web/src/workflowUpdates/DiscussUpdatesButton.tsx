import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  instructionUpdatesBrief,
  instructionUpdatesBriefName,
  type InstructionUpdateEntry,
} from "@t3tools/tasks-contracts/v1";
import { useGT } from "gt-react";
import type { ElementType, ReactElement } from "react";

import {
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../../../apps/web/src/composerDraftStore.ts";
import { useHandleNewThread } from "../../../../apps/web/src/hooks/useHandleNewThread.ts";
import { randomUUID } from "../../../../apps/web/src/lib/utils.ts";
import { useProjects } from "../../../../apps/web/src/state/entities.ts";

/** Puts the brief in a chat's composer: a short ask, and the full brief as an attached file. */
function placeBrief(
  target: ComposerThreadTarget,
  entries: ReadonlyArray<InstructionUpdateEntry>,
  ask: string,
) {
  const store = useComposerDraftStore.getState();
  const file = new File([instructionUpdatesBrief(entries)], instructionUpdatesBriefName(entries), {
    type: "text/markdown",
  });
  store.addFiles(
    target,
    [
      {
        type: "file",
        id: randomUUID(),
        name: file.name,
        mimeType: "text/markdown",
        sizeBytes: file.size,
        file,
      },
    ],
    { appendReference: true },
  );
  const prompt = useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "";
  if (!prompt.includes(ask)) {
    store.setPrompt(target, `${prompt}${prompt && !/\s$/.test(prompt) ? " " : ""}${ask}`);
  }
}

/**
 * Opens a chat about the given updates with the brief ready in its composer, never
 * sent. It opens in a project of the updates' own environment: the chat's tools
 * change the install they run on.
 */
export function DiscussUpdatesButton({
  environmentId,
  entries,
  render,
  onOpened,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<InstructionUpdateEntry>;
  /** The button to draw; it gets the label. */
  readonly render: ReactElement<Record<string, unknown>>;
  readonly onOpened?: () => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const ask =
    entries.length === 1
      ? gt`Help me decide how to apply this update. Look at how I work first, and change nothing until I agree.`
      : gt`Help me decide how to apply these updates. Look at how I work first, and change nothing until I agree.`;

  const project =
    defaultProjectRef?.environmentId === environmentId
      ? defaultProjectRef
      : (() => {
          const found = projects.find(
            (candidate) =>
              candidate.environmentId === environmentId && candidate.archivedAt == null,
          );
          return found ? scopeProjectRef(found.environmentId, found.id) : null;
        })();
  const openNewChat = () => {
    onOpened?.();
    if (project === null) return;
    void handleNewThread(project, { prompt: ask }).then(
      (draft) => draft && placeBrief(draft.draftId, entries, ask),
    );
  };

  const ButtonElement = render.type as ElementType;
  return (
    <ButtonElement
      {...render.props}
      disabled={project === null}
      data-track="instruction-updates.discuss"
      onClick={openNewChat}
    >
      {gt`Discuss in a chat`}
    </ButtonElement>
  );
}
