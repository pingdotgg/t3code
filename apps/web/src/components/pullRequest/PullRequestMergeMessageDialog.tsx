import {
  pullRequestMergeMessageDraft,
  pullRequestMergeMessageDraftState,
  type PullRequestMergeMessageAction,
  type PullRequestMergeMessageDraft,
} from "@t3tools/client-runtime/pull-request-merge-message";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestCommitMessage,
  PullRequestMessageMergeMethod,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useId, useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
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
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";

/** Mounted only while open, so each opening reads the host's message for the current head. */
export function PullRequestMergeMessageDialog({
  environmentId,
  reference,
  mergeMethod,
  actions,
  shownHeadSha,
  onClose,
  onSubmit,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  mergeMethod: PullRequestMessageMergeMethod;
  /** The first is the default; a PR that can merge now may also wait for its checks instead. */
  actions: ReadonlyArray<{
    readonly action: PullRequestMergeMessageAction;
    readonly label: string;
  }>;
  shownHeadSha: string | undefined;
  onClose: () => void;
  onSubmit: (
    action: PullRequestMergeMessageAction,
    message: PullRequestCommitMessage,
    headSha: string,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const id = useId();
  const resolve = useMessages();
  const query = useEnvironmentQuery(
    pullRequestEnvironment.mergeMessage({
      environmentId,
      input: { ...reference, mergeMethod },
    }),
    resolve,
  );
  const [draft, setDraft] = useState<PullRequestMergeMessageDraft | null>(null);
  const [sending, setSending] = useState<PullRequestMergeMessageAction | null>(null);
  const [openedAt] = useState(Date.now);
  const refreshOnOpen = useEffectEvent(() => {
    if (!query.isPending && query.dataUpdatedAt < openedAt) query.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each opening asks the host again, even while another editor holds an older answer
  useEffect(() => refreshOnOpen(), []);
  if (draft === null && query.data !== null && !query.isPending && query.dataUpdatedAt >= openedAt)
    setDraft(pullRequestMergeMessageDraft(query.data, shownHeadSha));
  const latestHeadSha = query.data?.headSha;
  const draftState = pullRequestMergeMessageDraftState(draft, latestHeadSha, resolve);
  const canSubmit = draftState.canSubmit && sending === null;
  const send = (action: PullRequestMergeMessageAction) => {
    if (draft === null || !canSubmit) return;
    setSending(action);
    void onSubmit(action, { title: draft.title.trim(), body: draft.body }, draft.headSha).then(
      (sent) => {
        setSending(null);
        if (sent) onClose();
        // A refused merge usually means new commits, so ask which head the host has now.
        else query.refresh();
      },
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && sending === null) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const first = actions[0];
            if (first) send(first.action);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Commit message</T>
            </DialogTitle>
            <DialogDescription>
              {actions.every(({ action }) => action === "enable-auto-merge") ? (
                <T>Auto-merge writes this message when the checks pass.</T>
              ) : (
                <T>The merge writes this message in place of the host's default.</T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {draft === null ? (
              query.error !== null ? (
                <Alert variant="error">
                  <AlertDescription>{query.error}</AlertDescription>
                </Alert>
              ) : (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner className="size-4" />
                  <T>Loading the default message…</T>
                </div>
              )
            ) : (
              <div className="flex flex-col gap-4">
                {draftState.hasNewCommits && latestHeadSha !== undefined ? (
                  <Alert variant="warning">
                    <AlertDescription>
                      <T>
                        New commits arrived since you opened this page. Review them before you
                        include them.
                      </T>
                    </AlertDescription>
                    <AlertAction>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={sending !== null}
                        onClick={() => setDraft({ ...draft, headSha: latestHeadSha })}
                      >
                        <T>Include new commits</T>
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}
                {draftState.error !== null ? (
                  <Alert variant="error">
                    <AlertDescription>{draftState.error}</AlertDescription>
                  </Alert>
                ) : null}
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-title`}>
                    <T context="commit message">Title</T>
                  </Label>
                  <Input
                    id={`${id}-title`}
                    value={draft.title}
                    aria-invalid={draft.title.trim() === "" || undefined}
                    disabled={sending !== null}
                    onChange={(event) =>
                      setDraft({ ...draft, title: event.target.value.replace(/[\r\n]+/g, " ") })
                    }
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-body`}>
                    <T>Extended description</T>
                  </Label>
                  <Textarea
                    id={`${id}-body`}
                    value={draft.body}
                    rows={8}
                    disabled={sending !== null}
                    placeholder={gt`Optional`}
                    onChange={(event) => setDraft({ ...draft, body: event.target.value })}
                  />
                </div>
              </div>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={sending !== null} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            {actions.map(({ action, label }, index) => (
              <Button
                key={action}
                type={index === 0 ? "submit" : "button"}
                variant={index === 0 ? "default" : "outline"}
                disabled={!canSubmit}
                {...(index === 0 ? {} : { onClick: () => send(action) })}
              >
                {sending === action
                  ? action === "enable-auto-merge"
                    ? gt`Enabling...`
                    : gt`Merging...`
                  : label}
              </Button>
            ))}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
