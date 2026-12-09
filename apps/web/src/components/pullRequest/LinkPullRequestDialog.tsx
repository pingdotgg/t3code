import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { m } from "~/i18n/messages";

import {
  readThreadDetailSnapshot,
  readThreadShell,
  useProjects,
  useQuietThreadProjection,
  useThreadShell,
} from "~/state/entities";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerThreadOverlay } from "../chat/threadOverlayRetention";
import { Atom } from "effect/reactivity";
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
import { Input } from "../ui/input";

// Host in chat to survive command palette dismissal.
const linkPullRequestDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pull-requests:link-dialog-thread"),
);

registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && scopedThreadKey(current) !== threadKey) {
    appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
  }
});

function isThreadArchived(threadRef: ScopedThreadRef): boolean {
  return (
    readThreadShell(threadRef)?.archivedAt != null ||
    readThreadDetailSnapshot(threadRef)?.projection.thread.archivedAt != null
  );
}

export function openLinkPullRequestDialog(threadRef: ScopedThreadRef): void {
  if (isThreadArchived(threadRef)) return;
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && scopedThreadKey(current) === scopedThreadKey(threadRef)) return;
  appAtomRegistry.set(linkPullRequestDialogThreadAtom, { ...threadRef });
}

interface LinkPullRequestDialogProps {
  open: boolean;
  threadRef: ScopedThreadRef;
  projectId: string | null;
  onOpenChange: (open: boolean) => void;
}

export function LinkPullRequestDialogHost() {
  const threadRef = useAtomValue(linkPullRequestDialogThreadAtom);
  const thread = useThreadShell(threadRef);
  const detail = useQuietThreadProjection(threadRef !== null && thread === null ? threadRef : null);
  const linking = usePullRequestLinking(threadRef?.environmentId);
  const archived = thread?.archivedAt != null || detail?.projection.thread.archivedAt != null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss the external dialog atom when the target thread archives so later unarchiving does not reopen it
  useEffect(() => {
    if (
      archived &&
      threadRef !== null &&
      appAtomRegistry.get(linkPullRequestDialogThreadAtom) === threadRef
    ) {
      appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
    }
  }, [archived, threadRef]);
  if (threadRef === null || linking.mode === "unsupported" || archived) return null;
  return (
    <LinkPullRequestDialog
      open
      threadRef={threadRef}
      projectId={thread?.projectId ?? null}
      onOpenChange={(open) => {
        if (!open && appAtomRegistry.get(linkPullRequestDialogThreadAtom) === threadRef) {
          appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
        }
      }}
    />
  );
}

function LinkPullRequestDialog({
  open,
  threadRef,
  projectId,
  onOpenChange,
}: LinkPullRequestDialogProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const [reference, setReference] = useState("");
  const [dirty, setDirty] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const projects = useProjects();
  const ownProject = pullRequestLinkProject(
    projects.find(
      (project) => project.environmentId === threadRef.environmentId && project.id === projectId,
    )?.repositoryIdentity,
  );
  const linking = usePullRequestLinking(threadRef.environmentId);
  const [pending, setPending] = useState(false);

  const [openSeen, setOpenSeen] = useState(open);
  if (openSeen !== open) {
    setOpenSeen(open);
    if (open) {
      setReference("");
      setDirty(false);
      setSubmitError(null);
    }
  }

  const resolved = resolveLinkPullRequestInput(
    {
      reference,
      project: ownProject,
      hasProject: (reference) => linking.canLink(reference.url),
    },
    resolveMessage,
  );

  const submit = async () => {
    if (submittingRef.current) return;
    if (isThreadArchived(threadRef)) {
      onOpenChange(false);
      return;
    }
    setDirty(true);
    if (resolved === null || "error" in resolved) return;
    submittingRef.current = true;
    setSubmitError(null);
    setPending(true);
    const result = await settlePromise(() =>
      linking.changeLink(threadRef, resolved.link.url, true),
    );
    submittingRef.current = false;
    setPending(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setSubmitError(thrownErrorMessage(error, m) ?? m(msg("Could not link the pull request.")));
      return;
    }
    onOpenChange(false);
  };

  const validation = !dirty
    ? null
    : reference.trim().length === 0
      ? gt`Paste a pull request URL or enter 123 / #123.`
      : resolved === null
        ? gt`Use a pull request URL, 123, or #123.`
        : "error" in resolved
          ? resolved.error
          : null;

  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? undefined : onOpenChange(next))}>
      <DialogPopup className="max-w-xl" initialFocus={inputRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Link pull request</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Attach a pull request to this thread by its URL, or by its number for this thread's
              repository.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Input
            ref={inputRef}
            placeholder={gt`Pull request URL or #42`}
            value={reference}
            readOnly={pending}
            onChange={(event) => {
              setDirty(true);
              setReference(event.target.value);
              setSubmitError(null);
            }}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.repeat ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              ) {
                return;
              }
              event.preventDefault();
              void submit();
            }}
          />
          {resolved !== null && "link" in resolved ? (
            <p className="truncate text-muted-foreground text-xs">
              {resolved.link.host}/{resolved.link.repository} #{resolved.link.number}
            </p>
          ) : null}
          {(validation ?? submitError) ? (
            <p className="text-destructive text-xs">{validation ?? submitError}</p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={pending}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void submit()}
            disabled={pending || resolved === null || "error" in resolved}
          >
            {pending ? gt`Linking...` : gt({ context: "verb, button" })`Link`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
