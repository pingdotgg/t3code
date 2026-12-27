import type {
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitResetMode,
  GitUnapprovedPushHooks,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";

export function formatUnapprovedHooksLabels(hooks: GitUnapprovedPushHooks): string[] {
  return [...hooks.files, ...hooks.commands.map((item) => `${item.name}: ${item.command}`)];
}

export type CommitDialogRequest =
  | { readonly kind: "checkoutDetached"; readonly sha: string; readonly subject: string }
  | {
      readonly kind: "resetBranch";
      readonly sha: string;
      readonly subject: string;
      readonly currentBranch: string | null;
    }
  | {
      readonly kind: "pushHooksConfirm";
      readonly remote?: string | undefined;
      readonly branch?: string | undefined;
      readonly setUpstream?: boolean | undefined;
      readonly deleteRemoteRefName?: string | undefined;
      readonly hooks: readonly string[];
      readonly digest: string;
    };

type RunMutationFn = (
  action: GitHistoryMutationAction,
  options?: { readonly silentError?: boolean; readonly successMessage?: string },
) => Promise<GitHistoryMutationResult | null>;

export function CheckoutDetachedForm(props: {
  readonly request: Extract<CommitDialogRequest, { kind: "checkoutDetached" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: RunMutationFn;
}) {
  const gt = useGT();
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Checkout Detached HEAD")}</DialogTitle>
        <DialogDescription>
          {gt("Checking out commit {sha} detaches HEAD from any branch.", {
            sha: props.request.sha.slice(0, 8),
          })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <p className="text-xs text-muted-foreground">{props.request.subject}</p>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button
          size="sm"
          disabled={props.pending}
          onClick={() => {
            void props
              .runMutation({ kind: "checkout", ref: props.request.sha, detached: true })
              .then((res) => {
                if (res?.status === "ok") props.onClose();
              });
          }}
        >
          {gt("Checkout Revision")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ResetBranchForm(props: {
  readonly request: Extract<CommitDialogRequest, { kind: "resetBranch" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly runMutation: RunMutationFn;
}) {
  const gt = useGT();
  const [mode, setMode] = useState<GitResetMode>("mixed");
  const [confirmHard, setConfirmHard] = useState(false);
  const modes: readonly { value: GitResetMode; title: string; desc: string }[] = [
    {
      value: "soft",
      title: gt("Soft", { $context: "git reset mode" }),
      desc: gt("Files do not change; differences stay staged."),
    },
    {
      value: "mixed",
      title: gt("Mixed", { $context: "git reset mode" }),
      desc: gt("Files do not change; differences stay unstaged in Local Changes."),
    },
    {
      value: "hard",
      title: gt("Hard", { $context: "git reset mode" }),
      desc: gt("Discards all uncommitted tracked changes permanently."),
    },
    {
      value: "keep",
      title: gt("Keep", { $context: "git reset mode" }),
      desc: gt("Resets index and updates files without overwriting local uncommitted edits."),
    },
  ];

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Reset Current Branch to Here")}</DialogTitle>
        <DialogDescription>
          {gt("Reset {branch} to {sha} ({subject}).", {
            branch: props.request.currentBranch ?? "HEAD",
            sha: props.request.sha.slice(0, 8),
            subject: props.request.subject,
          })}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div role="radiogroup" aria-label={gt("Reset mode")} className="grid gap-2">
          {modes.map((item) => (
            <label
              key={item.value}
              className="flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-xs hover:bg-accent/50"
            >
              <input
                type="radio"
                name="git-reset-mode"
                value={item.value}
                checked={mode === item.value}
                onChange={() => {
                  setMode(item.value);
                  setConfirmHard(false);
                }}
                className="mt-0.5"
              />
              <span className="grid gap-0.5">
                <span className="font-semibold">{item.title}</span>
                <span className="text-muted-foreground">{item.desc}</span>
              </span>
            </label>
          ))}
        </div>
        {mode === "hard" ? (
          <label className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
            <Checkbox
              checked={confirmHard}
              onCheckedChange={(value) => setConfirmHard(Boolean(value))}
            />
            <span>
              {gt("I understand Hard Reset permanently discards uncommitted tracked changes.")}
            </span>
          </label>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button
          variant={mode === "hard" ? "destructive" : "default"}
          size="sm"
          disabled={props.pending || (mode === "hard" && !confirmHard)}
          onClick={() => {
            void props
              .runMutation({ kind: "reset", revision: props.request.sha, mode })
              .then((res) => {
                if (res?.status === "ok") props.onClose();
              });
          }}
        >
          {gt("Reset")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function PushHooksConfirmForm(props: {
  readonly request: Extract<CommitDialogRequest, { kind: "pushHooksConfirm" }>;
  readonly pending: boolean;
  readonly onClose: () => void;
  readonly onRequestChange: (next: CommitDialogRequest) => void;
  readonly runMutation: RunMutationFn;
}) {
  const gt = useGT();
  const handleConfirm = () => {
    const action: GitHistoryMutationAction = props.request.deleteRemoteRefName
      ? {
          kind: "deleteRef",
          refKind: "remote",
          name: props.request.deleteRemoteRefName,
          approvedPushHooksDigest: props.request.digest,
        }
      : {
          kind: "push",
          ...(props.request.remote ? { remote: props.request.remote } : {}),
          ...(props.request.branch ? { branch: props.request.branch } : {}),
          ...(props.request.setUpstream ? { setUpstream: true } : {}),
          approvedPushHooksDigest: props.request.digest,
        };
    void props.runMutation(action).then((res) => {
      if (res?.status === "push_hooks_unapproved" && res.unapprovedPushHooks) {
        props.onRequestChange({
          ...props.request,
          hooks: formatUnapprovedHooksLabels(res.unapprovedPushHooks),
          digest: res.unapprovedPushHooks.digest,
        });
        return;
      }
      if (res?.status === "ok") props.onClose();
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt("Approve Git Push Hooks?")}</DialogTitle>
        <DialogDescription>
          {gt("This repository defines executable push hooks that have not been approved yet.")}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ul className="list-inside list-disc font-mono text-xs text-muted-foreground">
          {props.request.hooks.map((hook) => (
            <li key={hook}>{hook}</li>
          ))}
        </ul>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" />}>{gt("Cancel")}</DialogClose>
        <Button size="sm" disabled={props.pending} onClick={handleConfirm}>
          {gt("Run Hooks and Push")}
        </Button>
      </DialogFooter>
    </>
  );
}
