import { useAtomValue } from "@effect/atom-react";
import { AuthFilesystemReadScope } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEnvironmentScope } from "~/state/session";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  discardClosedDraft,
  downloadFileDraft,
  reviewFileDraft,
  reviewedFileDraftAtom,
  type FileSaveTarget,
} from "./fileSaveSessions";
import { optimisticFileAtom } from "./projectFilesQueryState";

function close() {
  reviewFileDraft(null);
}

export function FileDraftDialogHost() {
  const target = useAtomValue(reviewedFileDraftAtom);
  return target ? <FileDraftDialog target={target} /> : null;
}

function FileDraftDialog({ target }: { target: FileSaveTarget }) {
  const gt = useGT();
  const { environmentId, cwd, relativePath } = target;
  const draft = useAtomValue(optimisticFileAtom(environmentId, cwd, relativePath));
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  if (!draft || draft.saved) return null;
  return (
    <DialogWindow onWindowClosed={close}>
      <Dialog open onOpenChange={close}>
        <DialogPopup initialFocus={false}>
          <DialogHeader>
            <DialogTitle className="break-all">{relativePath}</DialogTitle>
            <DialogDescription className="break-all">{cwd}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {canRead ? (
              <>
                {draft.conflict?.backupPath ? (
                  <p className="mb-2 break-all text-xs select-text">{gt`Backup: ${{ path: draft.conflict.backupPath }}`}</p>
                ) : null}
                <pre className="max-h-[50vh] overflow-auto text-xs select-text">
                  {draft.data.contents}
                </pre>
              </>
            ) : (
              <T>This connection cannot read host files.</T>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button variant="destructive-outline" onClick={() => discardClosedDraft(target)}>
              <T>Discard draft</T>
            </Button>
            <Button
              disabled={!canRead}
              onClick={() => downloadFileDraft(relativePath, draft.data.contents)}
            >
              <T>Download draft</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
