import { useAtomValue } from "@effect/atom-react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { threadHandoffDialog } from "~/state/threadHandoff";
import { DialogWindow } from "../DialogWindow";
import { ThreadHandoffForm } from "./ThreadHandoffForm";

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ThreadHandoffForm
        threadRef={request.threadRef}
        onClose={close}
        isOpen={() => appAtomRegistry.get(threadHandoffDialog.atom) === request}
      />
    </DialogWindow>
  );
}
