import { useGT } from "gt-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";

export interface DeleteEntryTarget {
  readonly relativePath: string;
  readonly kind: "file" | "directory";
}

/** Three destinations need a panel-owned dialog; the shared confirm has two buttons. */
export function DeleteEntryDialog(props: {
  readonly target: DeleteEntryTarget | null;
  readonly canTrash: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (permanent: boolean) => void;
}) {
  const gt = useGT();
  const target = props.target;
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {target?.kind === "directory" ? gt`Delete folder?` : gt`Delete file?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {target?.kind === "directory"
              ? gt`This deletes ${{ path: target.relativePath }} and everything inside it.`
              : gt`This deletes ${{ path: target?.relativePath ?? "" }}.`}{" "}
            {props.canTrash
              ? gt`Move to Trash keeps it recoverable; Delete permanently cannot be undone.`
              : gt`It cannot be undone.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{gt`Cancel`}</AlertDialogClose>
          {props.canTrash ? (
            <AlertDialogAction onClick={() => props.onConfirm(false)}>
              {gt`Move to Trash`}
            </AlertDialogAction>
          ) : null}
          <Button variant="destructive" onClick={() => props.onConfirm(true)}>
            {gt`Delete permanently`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
