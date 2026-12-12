import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type ShowUiView,
} from "@t3tools/contracts";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DraftDocument } from "./DraftDocument";

export function UiDraftCard({
  environmentId,
  item,
  view,
  visibility,
}: {
  environmentId: EnvironmentId;
  item: Extract<OrchestrationV2TurnItem, { type: "ui_request" }>;
  view: Extract<ShowUiView, { type: "draft" }>;
  visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const gt = useGT();
  const command = serverEnvironment.editUiDraft;
  const permitted = useAtomValue(command.permissionAtom(environmentId));
  const edit = useAtomCommand(command, { label: "save draft", reportFailure: false });
  const canEdit = permitted && visibility === "local";
  const saved = item.draftEdit?.body ?? view.body;
  const revision = item.draftEdit?.revision ?? 0;
  const [copyError, setCopyError] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: () => setCopyError(true),
    onCopy: () => setCopyError(false),
  });
  const key = JSON.stringify([environmentId, item.threadId, item.id]);
  return (
    <section data-v2-item-type={item.type}>
      <DraftDocument
        key={key}
        undoKey={key}
        title={view.title}
        body={saved}
        revision={revision}
        changes={view.suggestions ?? []}
        reviewed={item.draftEdit?.reviewed ?? []}
        editable={canEdit}
        copied={isCopied}
        onCopy={(text) => void copyToClipboard(text, undefined)}
        onSave={async (body, expectedRevision, reviewed) => {
          const input = {
            threadId: item.threadId,
            turnItemId: item.id,
            expectedRevision,
            body,
            reviewed,
          };
          const previous = item.draftEdit?.reviewed ?? [];
          const exit = await edit({ environmentId, input });
          if (exit._tag !== "Success") throw new Error("draft save failed");
          if (reviewed.length === previous.length) {
            ThreadUndo.invalidate("draft-review", key);
            return;
          }
          showThreadUndoNotice({
            action: "Reviewed",
            inlineKey: reviewed.length - previous.length > 1 ? key : undefined,
            claim: ThreadUndo.begin("draft-review", key),
            failureTitle: gt`Failed to undo draft review`,
            undo: () =>
              edit({
                environmentId,
                input: {
                  ...input,
                  expectedRevision: expectedRevision + 1,
                  body: saved,
                  reviewed: previous,
                },
              }),
          });
        }}
      />
      {copyError && (
        <p role="alert">
          <T>Could not copy to clipboard.</T>
        </p>
      )}
    </section>
  );
}
