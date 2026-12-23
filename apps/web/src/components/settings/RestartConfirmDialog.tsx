import { T } from "gt-react";
import type { ReactNode } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

export function RestartConfirmDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly isUpdating: boolean;
  readonly error: string | null;
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly confirmLabel: ReactNode;
  readonly confirmVariant?: "default" | "destructive";
  readonly onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={props.open}
      onOpenChange={(open) => {
        if (props.isUpdating) return;
        props.onOpenChange(open);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        {props.error ? <p className="px-6 pb-4 text-sm text-destructive">{props.error}</p> : null}
        <AlertDialogFooter>
          <AlertDialogClose disabled={props.isUpdating} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant={props.confirmVariant ?? "default"}
            disabled={props.isUpdating}
            onClick={props.onConfirm}
          >
            {props.isUpdating ? (
              <>
                <Spinner size="sm" />
                <T>Restarting…</T>
              </>
            ) : (
              props.confirmLabel
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
