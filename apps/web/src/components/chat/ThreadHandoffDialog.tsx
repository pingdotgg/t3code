import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense } from "react";

import { threadHandoffDialog } from "~/state/threadHandoff";
import { DialogWindow } from "../DialogWindow";

const LazyThreadHandoffDialogBody = lazy(() =>
  import("./ThreadHandoffDialogBody").then((module) => ({
    default: module.ThreadHandoffDialogBody,
  })),
);

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyThreadHandoffDialogBody threadRef={request.threadRef} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}
