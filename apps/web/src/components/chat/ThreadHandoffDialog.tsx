import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadHandoffDialog } from "~/state/threadHandoff";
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
import { ThreadHandoffForm } from "./ThreadHandoffForm";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffForm
        threadRef={request.threadRef}
        target={request.environmentId}
        dialog={{ close, isOpen: () => appAtomRegistry.get(threadHandoffDialog.atom) === request }}
      >
        {({ fields, submit }) => (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) close();
            }}
          >
            <DialogPopup className="max-w-lg">
              <DialogHeader>
                <DialogTitle>
                  <T>Continue on another machine</T>
                </DialogTitle>
                <DialogDescription>
                  <T>
                    The thread moves with its conversation and its code, including commits you have
                    not pushed and uncommitted changes. This copy becomes read-only.
                  </T>
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <div className="flex flex-col gap-3">{fields}</div>
              </DialogPanel>
              <DialogFooter>
                <Button variant="outline" size="sm" onClick={close}>
                  <T>Cancel</T>
                </Button>
                {submit}
              </DialogFooter>
            </DialogPopup>
          </Dialog>
        )}
      </ThreadHandoffForm>
    </DialogWindow>
  );
}
