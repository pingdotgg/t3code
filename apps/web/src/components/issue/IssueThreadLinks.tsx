import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { threadIssueKeysEqual, type IssueDetail, type IssueRef } from "@t3tools/contracts/issue";
import { useNavigate } from "@tanstack/react-router";
import { Link2Icon, Link2OffIcon, MessageSquareIcon, MonitorIcon } from "lucide-react";
import { useMessages, msg, T, useGT, plural, part } from "gt-react";
import { useRef, useState } from "react";

import { openCommandPalette } from "~/commandPaletteBus";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentSaved } from "~/state/environments";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useQuietThreadShellSelector,
} from "~/state/entities";
import { issueEnvironment } from "~/state/issues";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { ThreadLinkPicker } from "../ThreadLinkPicker";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** A linked thread on another machine; it opens only when this client has that machine saved. */
function RemoteThreadItem({ threadRef, label }: { threadRef: ScopedThreadRef; label: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const saved = useEnvironmentSaved(threadRef.environmentId);
  return (
    <MenuItem
      disabled={!saved}
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
    >
      <MonitorIcon aria-hidden />
      <MenuItemLabel>{gt`Thread on ${{ label }}`}</MenuItemLabel>
    </MenuItem>
  );
}

/**
 * The threads an issue is linked to, and the control that links it to one more: the thread it is
 * shown beside, or one picked from the environment when it is shown on its own.
 */
export function IssueThreadLinks({
  environmentId,
  reference,
  issue,
  threadRef,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef & { readonly host: string };
  issue: Pick<IssueDetail, "url" | "displayKey" | "title">;
  threadRef: ScopedThreadRef | null;
}) {
  const m = useMessages();
  const gt = useGT();
  const key = {
    tracker: reference.tracker,
    host: reference.host,
    scope: reference.scope,
    key: reference.key,
  };
  const sameEnvThreadRef = threadRef?.environmentId === environmentId ? threadRef : null;
  const linkState = useQuietThreadShellSelector(sameEnvThreadRef, (shell) => {
    if (shell === null) return "missing" as const;
    return (shell.issues ?? []).some((existing) => threadIssueKeysEqual(existing, key))
      ? ("linked" as const)
      : ("unlinked" as const);
  });
  const threadExists = linkState !== "missing";
  const linkedHere = linkState === "linked";
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const listsThreads = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.issueLinkedThreads === true,
  );
  const link = useAtomCommand(threadEnvironment.linkIssue, { reportFailure: false });
  const unlink = useAtomCommand(threadEnvironment.unlinkIssue, { reportFailure: false });
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const relationsAtom = issueEnvironment.linkedThreads({ environmentId, input: key });
  const relations = useEnvironmentQuery(listsThreads ? relationsAtom : null);
  // Retain the last count while refresh temporarily clears query data.
  const [lastRelations, setLastRelations] = useState(relations.data);
  if (relations.data !== null && relations.data !== lastRelations) {
    setLastRelations(relations.data);
  }
  const [pending, setPending] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const changeLink = async (threadId: ThreadId, remove: boolean) => {
    if (pending) return;
    setPending(true);
    const result = await (remove
      ? unlink({ environmentId, input: { threadId, ...key } })
      : link({
          environmentId,
          input: {
            threadId,
            ...key,
            projectId: reference.projectId,
            url: issue.url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "manual",
          },
        }));
    setPending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: remove ? m(msg("Could not unlink the issue")) : m(msg("Could not link the issue")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The server refused it.")),
        ),
      });
      return;
    }
    if (listsThreads) appAtomRegistry.refresh(relationsAtom);
    setPickerOpen(false);
  };

  const linkedThreads = visibleLinkedThreads(
    (relations.data ?? lastRelations)?.threads ?? [],
    environmentId,
    loadedThreadRefs,
    hiddenKeys,
    hidingAnywhere,
  );
  const linkedThreadsLabel =
    linkedThreads.length > 0
      ? gt`${plural(
          { count: linkedThreads.length },
          {
            one: part`Linked from ${{ count: linkedThreads.length }} thread`,
            other: part`Linked from ${{ count: linkedThreads.length }} threads`,
          },
        )}`
      : gt`Linked threads`;
  const remoteThreads = (relations.data ?? lastRelations)?.remote ?? [];
  const remoteThreadsLabel = gt`Linked threads on other machines`;
  // A failed read shows "?" and falls back to searching threads for the issue's link.
  const relationsKnown = (relations.data ?? lastRelations) !== null;
  return (
    <>
      {linkedThreads.length > 0 || (!relationsKnown && relations.error !== null) ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="xs"
              variant="ghost"
              aria-label={linkedThreadsLabel}
              onClick={() =>
                openCommandPalette({
                  query: issue.url,
                  ...(relationsKnown
                    ? { linkedThreads: { environmentId, threads: linkedThreads } }
                    : {}),
                })
              }
            >
              <MessageSquareIcon aria-hidden className="size-3.5" />
              <span aria-hidden>{linkedThreads.length || "?"}</span>
            </Button>
          }
          label={gt`${{ label: linkedThreadsLabel }}. Search in the command palette.`}
        />
      ) : null}
      {remoteThreads.length > 0 ? (
        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={<Button size="xs" variant="ghost" aria-label={remoteThreadsLabel} />}
              />
            }
            label={remoteThreadsLabel}
          >
            <MonitorIcon aria-hidden className="size-3.5" />
            <span aria-hidden>{remoteThreads.length}</span>
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            {remoteThreads.map((thread) => (
              <RemoteThreadItem
                key={`${thread.environmentId}:${thread.threadId}`}
                threadRef={thread}
                label={thread.environmentLabel}
              />
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
      {canOperate ? (
        <SharedTooltipTrigger
          render={
            <Button
              ref={triggerRef}
              size="icon-xs"
              variant="ghost"
              aria-label={linkedHere ? gt`Unlink from thread` : gt`Link to thread`}
              aria-pressed={!threadExists ? undefined : linkedHere}
              disabled={pending}
              onClick={() => {
                if (!threadExists || sameEnvThreadRef === null) setPickerOpen(true);
                else void changeLink(sameEnvThreadRef.threadId, linkedHere);
              }}
            />
          }
          label={
            linkedHere ? (
              <T>Unlink from this thread</T>
            ) : !threadExists ? (
              gt`Link to thread`
            ) : (
              <T>Link to this thread</T>
            )
          }
        >
          {linkedHere ? (
            <Link2OffIcon aria-hidden className="size-3.5" />
          ) : (
            <Link2Icon aria-hidden className="size-3.5" />
          )}
        </SharedTooltipTrigger>
      ) : null}
      {pickerOpen ? (
        <Dialog open onOpenChange={setPickerOpen}>
          <DialogPopup className="max-w-md" finalFocus={triggerRef} showCloseButton={false}>
            <DialogTitle className="sr-only">
              <T>Link issue to a thread</T>
            </DialogTitle>
            <ThreadLinkPicker
              environmentId={environmentId}
              pending={pending}
              isLinked={(candidate) =>
                (candidate.issues ?? []).some((existing) => threadIssueKeysEqual(existing, key))
              }
              onSelect={(threadId) => void changeLink(threadId, false)}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
