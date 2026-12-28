import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  buildSharedThreadContent,
  SHARED_ITEM_LABELS,
  sharedThreadErrorMessage,
} from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import type {
  CabriCodeSharedThreadCreateInput,
  CabriCodeSharedThreadVisibility,
} from "@t3tools/contracts/cabricodeCloud";
import { repositoryGroupingKeyOf, type ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadTranscript } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentRequestInvalidError } from "@t3tools/contracts/environmentHttp";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type Msg, msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { publishSharedThread, sharingOrganizationsAtom } from "~/cloud/cabricodeSharedThreads";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useProject, useThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { openShareSnapshotDialog, shareSnapshotDialog } from "./cabricodeShareSnapshotState";

export function CabriCodeShareSnapshotDialogHost() {
  const request = useAtomValue(shareSnapshotDialog.atom);
  if (request === null) return null;
  const close = () => shareSnapshotDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <ShareSnapshotDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

type Expiry = CabriCodeSharedThreadCreateInput["expiresInDays"];

const VISIBILITIES: ReadonlyArray<{
  readonly value: CabriCodeSharedThreadVisibility;
  readonly label: string;
}> = [
  { value: "org", label: msg("Organization members") },
  { value: "link", label: msg("Anyone with the link") },
];

const EXPIRIES: ReadonlyArray<{ readonly value: Expiry; readonly label: string | Msg }> = [
  { value: 1, label: msg("1 day") },
  { value: 7, label: msg("7 days") },
  { value: 30, label: msg("30 days") },
  { value: null, label: msg({ context: "a shared link that never expires" })`Never` },
];

type TranscriptState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly tooLong: boolean }
  | { readonly status: "ready"; readonly transcript: OrchestrationV2ThreadTranscript };

type PublishState =
  | { readonly status: "idle" }
  | { readonly status: "publishing" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "published"; readonly url: string };

const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);
const cleanLine = (text: string) => sanitizeSharedText(text).trim() || "Untitled";

function ShareSnapshotDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread && { environmentId: threadRef.environmentId, projectId: thread.projectId },
  );
  const organizations = useAtomValue(sharingOrganizationsAtom);
  const reloadOrganizations = useAtomRefresh(sharingOrganizationsAtom);
  const loadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const publishSnapshot = useAtomCommand(publishSharedThread, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const { environmentId, threadId } = threadRef;
  const [transcript, setTranscript] = useState<TranscriptState>({ status: "loading" });
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<CabriCodeSharedThreadVisibility>("org");
  const [expiresInDays, setExpiresInDays] = useState<Expiry>(7);
  const [includeReasoning, setIncludeReasoning] = useState(false);
  const [publishing, setPublishing] = useState<PublishState>({ status: "idle" });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the transcript from the thread's machine when the dialog opens
  useEffect(() => {
    let current = true;
    void loadTranscript({ environmentId, input: { threadId } }).then((result) => {
      if (!current) return;
      if (result._tag === "Success") {
        setTranscript({ status: "ready", transcript: result.value });
        return;
      }
      const error = squashAtomCommandFailure(result);
      setTranscript({
        status: "failed",
        tooLong:
          isEnvironmentRequestInvalidError(error) && error.reason === "thread_transcript_too_large",
      });
    });
    return () => {
      current = false;
    };
  }, [environmentId, loadTranscript, threadId]);

  const built =
    transcript.status === "ready"
      ? buildSharedThreadContent(transcript.transcript, {
          includeReasoning,
          repository: project?.repositoryIdentity
            ? repositoryGroupingKeyOf(project.repositoryIdentity)
            : null,
          branch: thread?.branch ?? null,
        })
      : null;
  const content = built !== null && Result.isSuccess(built) ? built.success : null;
  const title =
    transcript.status === "ready" ? cleanLine(thread?.title ?? transcript.transcript.title) : "";
  const projectTitle = cleanLine(
    project ? (scratchProjectDefaultLabel(project, m) ?? project.title) : "",
  );
  const loadedOrgs = AsyncResult.isSuccess(organizations) ? organizations.value : null;
  const org = loadedOrgs?.orgs.find(
    ({ id: orgId }) => orgId === (pickedOrgId ?? loadedOrgs.defaultOrgId),
  );
  const busy = publishing.status === "publishing";

  const publish = async () => {
    if (content === null || org === undefined) return;
    setPublishing({ status: "publishing" });
    const result = await publishSnapshot({
      orgId: org.id,
      snapshot: { ...threadRef, title, projectTitle, visibility, expiresInDays, content },
    });
    if (result._tag === "Success") {
      setPublishing({ status: "published", url: result.value.url });
    } else if (isAtomCommandInterrupted(result)) {
      setPublishing({ status: "idle" });
    } else {
      setPublishing({
        status: "failed",
        message: sharedThreadErrorMessage(squashAtomCommandFailure(result), m),
      });
    }
  };

  const loadError =
    transcript.status === "failed"
      ? transcript.tooLong
        ? gt`This conversation is too long to share.`
        : gt`Check that its environment is connected and up to date, then try again.`
      : built !== null && content === null
        ? gt`This conversation is too long to share.`
        : AsyncResult.isFailure(organizations)
          ? gt`Could not load your organizations.`
          : null;
  const canRetry =
    (transcript.status === "failed" && !transcript.tooLong) || AsyncResult.isFailure(organizations);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>Share snapshot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Publishes a read-only copy of this conversation as it is now. Commands, diffs, files
              and attachments are left out, and later messages are not added.
            </T>
          </DialogDescription>
        </DialogHeader>
        {publishing.status === "published" ? (
          <DialogPanel>
            <div className="space-y-3">
              <p className="text-muted-foreground text-sm">
                {visibility === "link"
                  ? gt`Anyone with this link can read the copy. The link is shown only once, so copy it now.`
                  : gt`Members of the organization can open this link after they sign in.`}
              </p>
              <div className="flex items-center gap-2">
                <Input
                  data-broadcast-field
                  readOnly
                  aria-label={gt`Snapshot link`}
                  value={publishing.url}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button size="sm" variant="outline" onClick={() => copyToClipboard(publishing.url)}>
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                  {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
                </Button>
              </div>
            </div>
          </DialogPanel>
        ) : (
          <DialogPanel>
            <div className="space-y-4">
              <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <span id={`${id}-org`} className="text-xs font-medium">
                    <T>Organization</T>
                  </span>
                  <Select
                    value={org?.id ?? null}
                    onValueChange={(value) => setPickedOrgId(value)}
                    disabled={busy || loadedOrgs === null}
                  >
                    <SelectTrigger aria-labelledby={`${id}-org`}>
                      <SelectValue>{org?.name ?? gt`Choose an organization`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {loadedOrgs?.orgs.map(({ id: orgId, name }) => (
                        <SelectItem key={orgId} value={orgId}>
                          {name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <span id={`${id}-visibility`} className="text-xs font-medium">
                    <T>Who can read it</T>
                  </span>
                  <Select
                    value={visibility}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (value === null) return;
                      setVisibility(value);
                      // A link that anyone can use has to end.
                      if (value === "link" && expiresInDays === null) setExpiresInDays(7);
                    }}
                  >
                    <SelectTrigger aria-labelledby={`${id}-visibility`}>
                      <SelectValue>
                        {m(VISIBILITIES.find(({ value }) => value === visibility)!.label)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {VISIBILITIES.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {m(label)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <span id={`${id}-expiry`} className="text-xs font-medium">
                    <T>Expires after</T>
                  </span>
                  <Select
                    value={String(expiresInDays)}
                    disabled={busy}
                    onValueChange={(value) => {
                      const expiry = EXPIRIES.find((option) => String(option.value) === value);
                      if (expiry) setExpiresInDays(expiry.value);
                    }}
                  >
                    <SelectTrigger aria-labelledby={`${id}-expiry`}>
                      <SelectValue>
                        {m(EXPIRIES.find(({ value }) => value === expiresInDays)!.label)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {EXPIRIES.filter(({ value }) => visibility === "org" || value !== null).map(
                        ({ value, label }) => (
                          <SelectItem key={String(value)} value={String(value)}>
                            {m(label)}
                          </SelectItem>
                        ),
                      )}
                    </SelectPopup>
                  </Select>
                </div>
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={includeReasoning}
                  disabled={busy}
                  onCheckedChange={setIncludeReasoning}
                />
                <T>Include reasoning summaries</T>
              </label>
              <div className="space-y-1.5">
                <h3 className="text-xs font-medium">
                  <T>What will be shared</T>
                </h3>
                <p className="text-muted-foreground text-xs">
                  <T>
                    Known secret formats are removed automatically, but some can be missed. Read the
                    preview before you publish.
                  </T>
                </p>
                {content !== null ? (
                  <div
                    role="region"
                    aria-label={gt`Preview of the shared copy`}
                    tabIndex={0}
                    className="max-h-72 space-y-3 overflow-y-auto rounded-lg border p-3 text-xs"
                  >
                    <div>
                      <p className="text-sm font-medium">{title}</p>
                      <p className="text-muted-foreground">
                        {[projectTitle, content.repository, content.branch]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <ol className="space-y-3">
                      {content.items.map((item, index) => (
                        <li
                          // oxlint-disable-next-line react/no-array-index-key -- a fixed copy, never reordered
                          key={index}
                          className="[contain-intrinsic-size:auto_4rem] [content-visibility:auto]"
                        >
                          <p className="font-medium text-muted-foreground">
                            {m(SHARED_ITEM_LABELS[item.kind])}
                          </p>
                          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                            {item.text}
                          </p>
                        </li>
                      ))}
                    </ol>
                    {content.items.length === 0 ? (
                      <p className="text-muted-foreground">
                        <T>There is nothing to share yet.</T>
                      </p>
                    ) : null}
                  </div>
                ) : transcript.status === "loading" ? (
                  <p role="status" className="text-muted-foreground text-xs">
                    <T>Loading the conversation…</T>
                  </p>
                ) : null}
              </div>
              {loadError !== null ? (
                <div className="flex items-center gap-2">
                  <p role="alert" className="text-destructive text-xs">
                    {loadError}
                  </p>
                  {canRetry ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        // A new request mounts a new dialog, which reads the transcript again.
                        if (transcript.status === "failed") openShareSnapshotDialog(threadRef);
                        if (AsyncResult.isFailure(organizations)) reloadOrganizations();
                      }}
                    >
                      <T>Try again</T>
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {publishing.status === "failed" ? (
                <p role="alert" className="text-destructive text-xs">
                  {publishing.message}
                </p>
              ) : null}
            </div>
          </DialogPanel>
        )}
        <DialogFooter>
          {publishing.status === "published" ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                onClick={() => void publish()}
                disabled={busy || org === undefined || !content?.items.length}
              >
                {busy ? gt`Publishing…` : gt`Publish snapshot`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
