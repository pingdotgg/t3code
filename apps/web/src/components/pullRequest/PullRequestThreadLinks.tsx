import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { visibleLinkedThreads } from "@t3tools/client-runtime/state/threads";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestLinkedThreadsResult,
  PullRequestRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { MessageSquareIcon } from "lucide-react";
import { useMessages, Select, msg, T, useGT, select, plural, part } from "gt-react";
import { useState } from "react";

import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { normalizeThreadPullRequestKey } from "@t3tools/client-runtime/thread-pull-requests";
import {
  useAnyEnvironmentHiding,
  useEnvironmentThreadRefs,
  useQuietThreadShellSelector,
  useThreadRefs,
} from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { pullRequestEnvironment, useLinkedThreadsAcrossEnvironments } from "~/state/pullRequests";
import { environmentThreadShells } from "~/state/threads";
import { useEnvironmentQuery } from "~/state/query";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { openCommandPalette } from "~/commandPaletteBus";
import { Button } from "../ui/button";
import { ThreadLinkPicker } from "../ThreadLinkPicker";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { MenuItem } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { PullRequestGlyph } from "./pullRequestIcons";

import { changeRequestTermKind } from "./changeRequestTerm";

interface PullRequestThreadLinksProps {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  url: string;
  threadRef: ScopedThreadRef | null;
  display: "count" | "menu-item" | "picker";
  /** Every environment holding the repository; the list shows it from only one of them. */
  repositoryEnvironments?: ReadonlyArray<{ environmentId: EnvironmentId; projectId: ProjectId }>;
  onPickerOpenChange?: (open: boolean) => void;
}

export function PullRequestThreadLinks(props: PullRequestThreadLinksProps) {
  const supported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      threadPullRequestLinkMode(configs.get(props.environmentId)?.environment.capabilities) !==
      "unsupported",
  );
  if (!supported) {
    return null;
  }
  return <EnabledPullRequestThreadLinks key={`${props.environmentId}:${props.url}`} {...props} />;
}

function EnabledPullRequestThreadLinks({
  environmentId,
  reference,
  url,
  threadRef,
  display,
  repositoryEnvironments = [],
  onPickerOpenChange,
}: PullRequestThreadLinksProps) {
  const m = useMessages();
  const parsedUrl = sourceControlClients.parseChangeRequestUrl(url);
  const parsed = parsedUrl?.link ?? null;
  const term = changeRequestTermKind(
    (parsedUrl?.definition ?? sourceControlClients.get(undefined)).changeRequest,
  );
  const linking = usePullRequestLinking(environmentId);
  const sameEnvThreadRef = threadRef?.environmentId === environmentId ? threadRef : null;
  const linkState = useQuietThreadShellSelector(sameEnvThreadRef, (shell) => {
    if (shell === null) return "missing" as const;
    return linking.isLinked(shell, url) ? ("linked" as const) : ("unlinked" as const);
  });
  const currentThreadRef = linkState === "missing" ? null : sameEnvThreadRef;
  const linkedHere = linkState === "linked";
  const hiddenKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const hidingAnywhere = useAnyEnvironmentHiding();
  const loadedThreadRefs = useEnvironmentThreadRefs(environmentId);
  const relations = useEnvironmentQuery(
    linking.mode === "multiple" && display !== "menu-item"
      ? pullRequestEnvironment.linkedThreads({
          environmentId,
          input:
            parsed === null
              ? reference
              : { ...reference, ...normalizeThreadPullRequestKey(parsed) },
        })
      : null,
  );
  const others =
    linking.mode === "multiple" && display === "count" && parsed !== null
      ? repositoryEnvironments.filter((entry) => entry.environmentId !== environmentId)
      : [];
  // A string key keeps unrelated server config updates from re-rendering the badge.
  const configuredOthers = useAtomValue(environmentPresentations.serverConfigsAtom, (configs) =>
    others
      .filter((entry) => configs.has(entry.environmentId))
      .map((entry) => entry.environmentId)
      .join("\n"),
  ).split("\n");
  const elsewhere = others.filter((entry) => configuredOthers.includes(entry.environmentId));
  const elsewhereRelations = useLinkedThreadsAcrossEnvironments(
    elsewhere.map((entry) => ({
      environmentId: entry.environmentId,
      input: {
        ...reference,
        projectId: entry.projectId,
        ...(parsed === null ? {} : normalizeThreadPullRequestKey(parsed)),
      },
    })),
  );
  const threadRefs = useThreadRefs(elsewhere.length > 0);
  // Retain the last count while refresh temporarily clears query data.
  const gt = useGT();
  const [lastRelations, setLastRelations] = useState(relations.data);
  if (relations.data !== null && relations.data !== lastRelations) {
    setLastRelations(relations.data);
  }
  const [pending, setPending] = useState(false);

  const changeLink = async (threadId: ThreadId, remove: boolean) => {
    if (parsed === null || pending) return;
    setPending(true);
    const result = await settlePromise(() =>
      linking.changeLink(scopeThreadRef(environmentId, threadId), url, !remove),
    );
    setPending(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: remove
          ? m(
              msg`Could not unlink the ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}`,
            )
          : m(
              msg`Could not link the ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )}`,
            ),
        description: thrownErrorMessage(error, m) ?? String(error),
      });
      return;
    }
    if (linking.mode === "multiple") {
      appAtomRegistry.refresh(
        pullRequestEnvironment.linkedThreads({
          environmentId,
          input: { ...reference, ...normalizeThreadPullRequestKey(parsed) },
        }),
      );
    }
    onPickerOpenChange?.(false);
  };

  if (parsed === null || (!linkedHere && !linking.canLink(url))) return null;
  const linkedThreadGroups: Array<{
    environmentId: EnvironmentId;
    threads: PullRequestLinkedThreadsResult["threads"];
  }> = [
    {
      environmentId,
      threads: visibleLinkedThreads(
        linking.mode === "multiple" ? ((relations.data ?? lastRelations)?.threads ?? []) : [],
        environmentId,
        loadedThreadRefs,
        hiddenKeys,
        hidingAnywhere,
      ),
    },
    ...elsewhereRelations.values.map(([answerEnvironmentId, answer]) => ({
      environmentId: answerEnvironmentId,
      threads: visibleLinkedThreads(
        answer.threads,
        answerEnvironmentId,
        threadRefs.filter((ref) => ref.environmentId === answerEnvironmentId),
        hiddenKeys,
        hidingAnywhere,
      ),
    })),
  ];
  const linkedThreads = linkedThreadGroups.flatMap((group) => group.threads);
  const readFailed = relations.error !== null || elsewhereRelations.error !== null;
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
  return (
    <>
      {display === "count" && (linkedThreads.length > 0 || readFailed) ? (
        <SharedTooltipTrigger
          render={
            <Button
              size="xs"
              variant="ghost"
              aria-label={linkedThreadsLabel}
              onClick={() =>
                openCommandPalette({
                  query: url,
                  ...(linkedThreads.length === 0 ? {} : { linkedThreads: linkedThreadGroups }),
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
      {display === "menu-item" ? (
        <MenuItem
          disabled={pending}
          onClick={() => {
            if (currentThreadRef !== null) {
              void changeLink(currentThreadRef.threadId, linkedHere);
            } else {
              onPickerOpenChange?.(true);
            }
          }}
        >
          {linkedHere ? (
            <PullRequestGlyph.unlink aria-hidden className="size-3.5" />
          ) : (
            <PullRequestGlyph.link aria-hidden className="size-3.5" />
          )}
          {linkedHere
            ? gt`Unlink from this thread`
            : currentThreadRef
              ? gt`Link to this thread`
              : gt`Link to thread`}
        </MenuItem>
      ) : null}
      {display === "picker" ? (
        <Dialog open onOpenChange={onPickerOpenChange}>
          <DialogPopup className="max-w-md" showCloseButton={false}>
            <DialogTitle className="sr-only">
              <T>
                Link{" "}
                <Select value={term} mr="merge request" cr="change request">
                  pull request
                </Select>{" "}
                to a thread
              </T>
            </DialogTitle>
            <ThreadLinkPicker
              environmentId={environmentId}
              pending={pending}
              isLinked={(candidate) => linking.isLinked(candidate, url)}
              onSelect={(threadId) => void changeLink(threadId, false)}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
