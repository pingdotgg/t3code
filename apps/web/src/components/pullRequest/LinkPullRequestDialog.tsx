import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useId, useRef, useState } from "react";

import { usePullRequestPreviewTarget } from "~/lib/openPullRequestLink";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { linkedPullRequestDetailAtom, useRepositoryLabel } from "~/state/pullRequests";
import { environmentThreadShells } from "~/state/threads";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { textDirection } from "~/textDirection";
import { threadPopoutWindow } from "~/threadPopoutStore";
import { registerChatOverlay } from "../chat/threadOverlayRetention";
import * as Atom from "effect/reactivity/Atom";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { MiddleTruncate } from "../ui/middle-truncate";
import { resolvePullRequestState } from "./pullRequestPresentation";
import { PullRequestGlyph } from "./pullRequestIcons";

// Host in chat to survive command palette dismissal.
const linkPullRequestDialogThreadAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("pull-requests:link-dialog-thread"),
);

registerChatOverlay((shown) => {
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && !shown(scopedThreadKey(current))) {
    appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
  }
});

export function openLinkPullRequestDialog(threadRef: ScopedThreadRef): void {
  const current = appAtomRegistry.get(linkPullRequestDialogThreadAtom);
  if (current !== null && scopedThreadKey(current) === scopedThreadKey(threadRef)) return;
  appAtomRegistry.set(linkPullRequestDialogThreadAtom, { ...threadRef });
}

interface LinkPullRequestDialogProps {
  open: boolean;
  threadRef: ScopedThreadRef;
  onOpenChange: (open: boolean) => void;
}

export function LinkPullRequestDialogHost() {
  const threadRef = useAtomValue(linkPullRequestDialogThreadAtom);
  const linking = usePullRequestLinking(threadRef?.environmentId);
  const view = useOwnerWindow();
  if (threadRef === null || linking.mode === "unsupported") return null;
  // Every chat view hosts this dialog; only the window that shows the thread opens it.
  if ((threadPopoutWindow(threadRef) ?? window) !== view) return null;
  return (
    <LinkPullRequestDialog
      open
      threadRef={threadRef}
      onOpenChange={(open) => {
        if (!open && appAtomRegistry.get(linkPullRequestDialogThreadAtom) === threadRef) {
          appAtomRegistry.set(linkPullRequestDialogThreadAtom, null);
        }
      }}
    />
  );
}

interface ResolvedLink {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

/**
 * The pull request an input resolves to: its title, author and state once the host answers,
 * and the bare host/repo #N line while it loads or when this environment can't read it.
 */
function LinkPullRequestPreview({
  environmentId,
  projectId,
  link,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | undefined;
  link: ResolvedLink;
}) {
  const messages = useMessages();
  // Typing a URL resolves a new number per keystroke; only ask the host once it settles.
  const settledUrl = useDebouncedValue(link.url, 300);
  const target = usePullRequestPreviewTarget(environmentId, settledUrl, projectId);
  const preview = useEnvironmentQuery(
    target !== null && settledUrl === link.url ? linkedPullRequestDetailAtom(target) : null,
  ).data;
  const repository = useRepositoryLabel({
    environmentId,
    projectId: projectId ?? null,
    host: link.host,
    repository: link.repository,
  });
  const identity = (
    <p className="flex min-w-0 items-baseline gap-1 text-muted-foreground text-xs">
      <MiddleTruncate value={`${link.host}/${repository}`} />
      <span className="shrink-0 tabular-nums">#{link.number}</span>
    </p>
  );
  if (preview === null) return identity;
  const state = resolvePullRequestState(
    { state: preview.state, isDraft: preview.isDraft ?? false },
    messages,
  );
  const author = preview.author?.login ?? "ghost";
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2.5">
      <state.Icon aria-hidden className={cn("size-4 shrink-0", state.toneClassName)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-foreground text-sm" dir={textDirection(preview.title)}>
          {preview.title}
        </p>
        {identity}
        <p className="truncate text-muted-foreground text-xs">
          <T>
            <Var>{author}</Var> wants to merge into <Var>{preview.baseBranch}</Var>
          </T>
        </p>
      </div>
      <span className="shrink-0 text-muted-foreground text-xs">{state.label}</span>
    </div>
  );
}

function LinkPullRequestDialog({ open, threadRef, onOpenChange }: LinkPullRequestDialogProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const inputRef = useRef<HTMLInputElement>(null);
  const submittingRef = useRef(false);
  const validationId = useId();
  const [reference, setReference] = useState("");
  const [dirty, setDirty] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const projectId =
    useAtomValue(environmentThreadShells.threadWorkspaceAtom(threadRef))?.projectId ?? null;
  const projects = useProjects();
  const project = projects.find(
    (project) => project.environmentId === threadRef.environmentId && project.id === projectId,
  );
  const ownProject = pullRequestLinkProject(project?.repositoryIdentity);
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
      setSubmitError(
        thrownErrorMessage(error, resolveMessage) ??
          resolveMessage(msg("Could not link the pull request.")),
      );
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
      <DialogPopup className="max-w-110" initialFocus={inputRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Link pull request</T>
          </DialogTitle>
          <DialogDescription>{gt`Paste a pull request URL or enter 123 / #123.`}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div>
            <InputGroup>
              <InputGroupAddon>
                <PullRequestGlyph.link aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                ref={inputRef}
                aria-invalid={validation !== null || undefined}
                aria-describedby={validation !== null ? validationId : undefined}
                font="mono"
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
            </InputGroup>
            <p
              id={validationId}
              aria-live="polite"
              aria-atomic="true"
              className={validation === null ? "sr-only" : "mt-4 text-destructive text-xs"}
            >
              {validation}
            </p>
          </div>
          {resolved !== null && "link" in resolved ? (
            <LinkPullRequestPreview
              environmentId={threadRef.environmentId}
              projectId={project?.id}
              link={resolved.link}
            />
          ) : null}
          {validation === null && submitError ? (
            <p role="alert" className="text-destructive text-xs">
              {submitError}
            </p>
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
