import type {
  EnvironmentId,
  PullRequestCommitMessage,
  PullRequestMessageMergeMethod,
  PullRequestRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useId, useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { Alert, AlertDescription } from "../ui/alert";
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

export type MergeMessageAction = "merge" | "enable-auto-merge";

type Draft = { readonly title: string; readonly body: string; readonly headSha: string };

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
  actions: ReadonlyArray<{ readonly action: MergeMessageAction; readonly label: string }>;
  shownHeadSha: string | undefined;
  onClose: () => void;
  onSubmit: (
    action: MergeMessageAction,
    message: PullRequestCommitMessage,
    headSha: string,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const id = useId();
  const query = useEnvironmentQuery(
    pullRequestEnvironment.mergeMessage({
      environmentId,
      input: { ...reference, mergeMethod },
    }),
    useMessages(),
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [sending, setSending] = useState<MergeMessageAction | null>(null);
  const [openedAt] = useState(Date.now);
  const refreshOnOpen = useEffectEvent(() => {
    if (!query.isPending && query.dataUpdatedAt < openedAt) query.refresh();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- each opening asks the host again, even while another editor holds an older answer
  useEffect(() => refreshOnOpen(), []);
  if (draft === null && query.data !== null && !query.isPending && query.dataUpdatedAt >= openedAt)
    setDraft(query.data);
  const title = draft?.title.trim() ?? "";
  const newerHead = draft !== null && shownHeadSha !== undefined && draft.headSha !== shownHeadSha;
  const canSubmit = draft !== null && title !== "" && !newerHead && sending === null;
  const send = (action: MergeMessageAction) => {
    if (!canSubmit) return;
    setSending(action);
    void onSubmit(action, { title, body: draft.body }, draft.headSha).then((sent) => {
      setSending(null);
      if (sent) onClose();
    });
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
                {newerHead ? (
                  <Alert variant="warning">
                    <AlertDescription>
                      <T>New commits arrived since you opened this page. Refresh to review them.</T>
                    </AlertDescription>
                  </Alert>
                ) : null}
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-title`}>
                    <T context="commit message">Title</T>
                  </Label>
                  <Input
                    id={`${id}-title`}
                    value={draft.title}
                    maxLength={1024}
                    aria-invalid={title === "" || undefined}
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
                    maxLength={65_536}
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
