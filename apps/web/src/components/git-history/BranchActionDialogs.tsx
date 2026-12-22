import type { GitHistoryMutationAction, GitHistoryMutationResult } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  CheckoutDetachedForm,
  formatUnapprovedHooksLabels,
  PushHooksConfirmForm,
  ResetBranchForm,
  type CommitDialogRequest,
} from "./CommitActionDialogs";

export type GitDialogRequest =
  | { readonly kind: "createBranch"; readonly startPoint: string; readonly startLabel: string }
  | { readonly kind: "createTag"; readonly revision: string }
  | { readonly kind: "renameBranch"; readonly oldName: string }
  | {
      readonly kind: "deleteRef";
      readonly refName: string;
      readonly shortName: string;
      readonly refKind: "local" | "remote" | "tag";
      readonly upstream?: string | null | undefined;
      readonly unmergedWarning?: string | null | undefined;
    }
  | CommitDialogRequest;

function dialogIdentityKey(req: GitDialogRequest): string {
  switch (req.kind) {
    case "deleteRef":
      return `deleteRef:${req.refName}`;
    case "createBranch":
      return `createBranch:${req.startPoint}`;
    case "createTag":
      return `createTag:${req.revision}`;
    case "renameBranch":
      return `renameBranch:${req.oldName}`;
    case "checkoutDetached":
      return `checkoutDetached:${req.sha}`;
    case "resetBranch":
      return `resetBranch:${req.sha}`;
    case "pushHooksConfirm":
      return `pushHooksConfirm:${req.branch ?? ""}:${req.deleteRemoteRefName ?? ""}`;
  }
}

interface BranchActionDialogsProps {
  readonly request: GitDialogRequest | null;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly onRequestChange: (next: GitDialogRequest | null) => void;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
}

export function BranchActionDialogs({
  request,
  pending,
  onClose,
  onRequestChange,
  runMutation,
}: BranchActionDialogsProps) {
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      {request ? (
        <DialogPopup>
          <BranchDialogBody
            key={dialogIdentityKey(request)}
            request={request}
            pending={pending}
            onClose={onClose}
            onRequestChange={onRequestChange}
            runMutation={runMutation}
          />
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function BranchDialogBody(
  props: Omit<BranchActionDialogsProps, "request"> & { readonly request: GitDialogRequest },
) {
  const { request } = props;
  switch (request.kind) {
    case "createBranch":
      return <CreateBranchForm {...props} request={request} />;
    case "createTag":
      return <CreateTagForm {...props} request={request} />;
    case "renameBranch":
      return <RenameBranchForm {...props} request={request} />;
    case "deleteRef":
      return <DeleteRefForm {...props} request={request} />;
    case "checkoutDetached":
      return <CheckoutDetachedForm {...props} request={request} />;
    case "resetBranch":
      return <ResetBranchForm {...props} request={request} />;
    case "pushHooksConfirm":
      return (
        <PushHooksConfirmForm
          {...props}
          request={request}
          onRequestChange={(next) => props.onRequestChange(next)}
        />
      );
  }
}

function CreateBranchForm(props: {
  readonly request: Extract<GitDialogRequest, { kind: "createBranch" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: BranchActionDialogsProps["runMutation"];
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [checkout, setCheckout] = useState(true);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        void props
          .runMutation({
            kind: "createBranch",
            name: trimmed,
            startPoint: props.request.startPoint,
            checkout,
          })
          .then((res) => {
            if (res?.status === "ok") props.onClose();
          });
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt("New Branch")}</DialogTitle>
        <DialogDescription>
          {gt("Create a branch starting at {source}.", { source: props.request.startLabel })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-xs font-medium">
          {gt("Branch name")}
          <Input
            dir="ltr"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={gt("feature/my-branch")}
            required
          />
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Checkbox checked={checkout} onCheckedChange={(value) => setCheckout(Boolean(value))} />
          <span>{gt("Checkout branch")}</span>
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button type="submit" size="sm" disabled={props.pending || !name.trim()}>
          {gt("Create")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function CreateTagForm(props: {
  readonly request: Extract<GitDialogRequest, { kind: "createTag" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: BranchActionDialogsProps["runMutation"];
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        void props
          .runMutation({
            kind: "createTag",
            name: trimmed,
            revision: props.request.revision,
            ...(message.trim() ? { message: message.trim() } : {}),
          })
          .then((res) => {
            if (res?.status === "ok") props.onClose();
          });
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt("New Tag")}</DialogTitle>
        <DialogDescription>
          {gt("Create a tag on commit {sha}.", { sha: props.request.revision.slice(0, 8) })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-xs font-medium">
          {gt("Tag name")}
          <Input
            dir="ltr"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={gt("v1.0.0")}
            required
          />
        </label>
        <label className="grid gap-1.5 text-xs font-medium">
          {gt("Annotation message (optional)")}
          <Input
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={gt("Release notes")}
          />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button type="submit" size="sm" disabled={props.pending || !name.trim()}>
          {gt("Create Tag")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function RenameBranchForm(props: {
  readonly request: Extract<GitDialogRequest, { kind: "renameBranch" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: BranchActionDialogsProps["runMutation"];
}) {
  const gt = useGT();
  const [newName, setNewName] = useState(props.request.oldName);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = newName.trim();
        if (!trimmed || trimmed === props.request.oldName) return;
        void props
          .runMutation({
            kind: "renameBranch",
            oldName: props.request.oldName,
            newName: trimmed,
          })
          .then((res) => {
            if (res?.status === "ok") props.onClose();
          });
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt("Rename Branch")}</DialogTitle>
        <DialogDescription>
          {gt("Rename local branch {name}.", { name: props.request.oldName })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-xs font-medium">
          {gt("New branch name")}
          <Input
            dir="ltr"
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            required
          />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button
          type="submit"
          size="sm"
          disabled={props.pending || !newName.trim() || newName.trim() === props.request.oldName}
        >
          {gt("Rename")}
        </Button>
      </DialogFooter>
    </form>
  );
}

function DeleteRefForm(props: {
  readonly request: Extract<GitDialogRequest, { kind: "deleteRef" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly onRequestChange: (next: GitDialogRequest | null) => void;
  readonly runMutation: BranchActionDialogsProps["runMutation"];
}) {
  const gt = useGT();
  const [alsoDeleteRemote, setAlsoDeleteRemote] = useState(false);
  const { request } = props;
  const trackedRemote = request.refKind === "local" && request.upstream ? request.upstream : null;

  const confirmDelete = async () => {
    const res = await props.runMutation({
      kind: "deleteRef",
      name: request.shortName,
      refKind: request.refKind,
      ...(request.unmergedWarning ? { force: true } : {}),
    });
    if (res?.status === "unmerged_branch_warning") {
      props.onRequestChange({
        ...request,
        unmergedWarning: res.message ?? "Branch contains unmerged commits.",
      });
      return;
    }
    if (res?.status === "push_hooks_unapproved" && res.unapprovedPushHooks) {
      props.onRequestChange({
        kind: "pushHooksConfirm",
        deleteRemoteRefName: request.shortName,
        hooks: formatUnapprovedHooksLabels(res.unapprovedPushHooks),
        digest: res.unapprovedPushHooks.digest,
      });
      return;
    }
    if (res?.status === "ok") {
      if (alsoDeleteRemote && trackedRemote) {
        const remRes = await props.runMutation({
          kind: "deleteRef",
          name: trackedRemote,
          refKind: "remote",
        });
        if (remRes?.status === "push_hooks_unapproved" && remRes.unapprovedPushHooks) {
          props.onRequestChange({
            kind: "pushHooksConfirm",
            deleteRemoteRefName: trackedRemote,
            hooks: formatUnapprovedHooksLabels(remRes.unapprovedPushHooks),
            digest: remRes.unapprovedPushHooks.digest,
          });
          return;
        }
      }
      props.onClose();
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {request.unmergedWarning ? gt("Branch Has Unmerged Commits") : gt("Delete Reference")}
        </DialogTitle>
        <DialogDescription>
          {request.unmergedWarning
            ? gt(
                "Branch {name} is not fully merged. Force deleting it may lose unmerged commits.",
                {
                  name: request.shortName,
                },
              )
            : gt("Delete {name}?", { name: request.shortName })}
        </DialogDescription>
      </DialogHeader>
      {trackedRemote || request.unmergedWarning ? (
        <DialogPanel>
          {request.unmergedWarning ? (
            <pre className="max-h-28 overflow-auto rounded border bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap">
              {request.unmergedWarning}
            </pre>
          ) : null}
          {trackedRemote ? (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={alsoDeleteRemote}
                onCheckedChange={(value) => setAlsoDeleteRemote(Boolean(value))}
              />
              <span>
                {gt("Also delete tracked remote branch ({remote})", { remote: trackedRemote })}
              </span>
            </label>
          ) : null}
        </DialogPanel>
      ) : null}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button variant="destructive" size="sm" disabled={props.pending} onClick={confirmDelete}>
          {request.unmergedWarning ? gt("Force Delete") : gt("Delete")}
        </Button>
      </DialogFooter>
    </>
  );
}
