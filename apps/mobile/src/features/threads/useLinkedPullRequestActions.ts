import {
  pullRequestLinkProject,
  resolveLinkPullRequestInput,
} from "@t3tools/client-runtime/pull-request-link-input";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  canStartThreadPullRequestWatch,
  planThreadPullRequestMutation,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadPullRequestKeysEqual } from "@t3tools/client-runtime/thread-pull-requests";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { AuthOrchestrationOperateScope, type ThreadPullRequestLink } from "@t3tools/contracts";
import * as Clipboard from "expo-clipboard";
import { useGT, select } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { MenuProps } from "../../components/ui/Menu.types";
import type { MarkdownFileContextMenu } from "../../native/SelectableMarkdownText.types";
import type { EnvironmentRuntimeState } from "../../state/remote-runtime-types";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

type MenuAction = MenuProps["actions"][number];

export function useLinkedPullRequestActions(input: {
  readonly thread: EnvironmentThreadShell | null;
  readonly project?: EnvironmentProject | null;
  readonly runtime: Pick<EnvironmentRuntimeState, "serverConfig"> | null;
}) {
  const gt = useGT();
  const { thread, project, runtime } = input;
  const terminology = sourceControlClients.get(project?.repositoryIdentity?.provider).changeRequest;
  const capabilities = runtime?.serverConfig?.environment.capabilities;
  const environmentId = thread?.environmentId;
  const threadId = thread?.id;
  const canOperate = useEnvironmentScope(environmentId ?? null, AuthOrchestrationOperateScope);
  const canEdit = canOperate && capabilities !== undefined;
  const canWatch = canOperate && capabilities?.threadPullRequestWatch === true;
  const canStartWatch = canWatch && thread !== null && canStartThreadPullRequestWatch(thread);
  const link = useAtomCommand(threadEnvironment.linkPullRequest, { reportFailure: false });
  const unlink = useAtomCommand(threadEnvironment.unlinkPullRequest, { reportFailure: false });
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: false });

  const run = async (
    failureTitle: string,
    pending: Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    const result = await pending;
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    Dialog.alert(failureTitle, errorDisplayMessage(cause, m) ?? gt`Try again.`);
  };

  const setLinked = (
    reference: { host: string; repository: string; number: number; url: string },
    linked: boolean,
  ) => {
    if (!threadId || !environmentId) return;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    const mutation = planThreadPullRequestMutation({
      capabilities: appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
        ?.environment.capabilities,
      threadId,
      reference,
      linked,
    });
    if (mutation === null) return;
    const term = changeRequestTermKind(
      sourceControlClients.findByChangeRequestUrl(reference.url)?.changeRequest ?? terminology,
    );
    void run(
      linked
        ? gt`${select(
            { term },
            {
              mr: "Couldn't link this merge request",
              cr: "Couldn't link this change request",
              other: "Couldn't link this pull request",
            },
          )}`
        : gt`${select(
            { term },
            {
              mr: "Couldn't unlink this merge request",
              cr: "Couldn't unlink this change request",
              other: "Couldn't unlink this pull request",
            },
          )}`,
      mutation.type === "thread.pull-request.link"
        ? link({ environmentId, input: mutation.input })
        : unlink({ environmentId, input: mutation.input }),
    );
  };

  const promptLink = () => {
    const term = changeRequestTermKind(terminology);
    Dialog.prompt({
      title: gt`${select(
        { term },
        {
          mr: "Link merge request",
          cr: "Link change request",
          other: "Link pull request",
        },
      )}`,
      message: gt`${select(
        { term },
        {
          mr: "Paste a merge request URL, or enter 123 / #123 for this thread's repository.",
          cr: "Paste a change request URL, or enter 123 / #123 for this thread's repository.",
          other: "Paste a pull request URL, or enter 123 / #123 for this thread's repository.",
        },
      )}`,
      placeholder: gt`${select(
        { term },
        {
          mr: "Merge request URL or #42",
          cr: "Change request URL or #42",
          other: "Pull request URL or #42",
        },
      )}`,
      initialValue: "",
      confirmText: gt({ context: "verb, confirms linking a pull request" })`Link`,
      onConfirm: (reference) => {
        const resolved = resolveLinkPullRequestInput(
          {
            reference,
            project: pullRequestLinkProject(project?.repositoryIdentity),
            hasProject: () => true,
          },
          m,
        );
        if (resolved === null) {
          Dialog.alert(
            gt`${select(
              { term },
              {
                mr: "Couldn't link this merge request",
                cr: "Couldn't link this change request",
                other: "Couldn't link this pull request",
              },
            )}`,
            gt`${select(
              { term },
              {
                mr: "Use a merge request URL, 123, or #123.",
                cr: "Use a change request URL, 123, or #123.",
                other: "Use a pull request URL, 123, or #123.",
              },
            )}`,
          );
          return;
        }
        if ("error" in resolved) {
          Dialog.alert(
            gt`${select(
              { term },
              {
                mr: "Couldn't link this merge request",
                cr: "Couldn't link this change request",
                other: "Couldn't link this pull request",
              },
            )}`,
            resolved.error,
          );
          return;
        }
        setLinked(resolved.link, true);
      },
    });
  };

  const menuActions = (link: ThreadPullRequestLink): MenuAction[] => {
    const open = link.snapshot === null || link.snapshot.state === "open";
    const watching = link.watch !== undefined;
    return [
      { id: "copy", title: gt`Copy link`, image: "link" },
      { id: "browser", title: gt`Open in browser`, image: "safari" },
      ...((watching ? canWatch : canStartWatch) && open
        ? [
            {
              id: "watch",
              title: watching ? gt`Stop watching` : gt`Watch for changes`,
              image: watching ? "eye.slash" : "eye",
            },
          ]
        : []),
      ...(canEdit
        ? [
            {
              id: "unlink",
              title: link.source === "stack" ? gt`Dismiss from thread` : gt`Unlink from thread`,
              image: "xmark",
              attributes: { destructive: true },
            },
          ]
        : []),
    ];
  };

  const onMenuAction = (link: ThreadPullRequestLink, action: string) => {
    if (action === "copy") {
      notifyClipboardWriteStart();
      void Clipboard.setStringAsync(link.url);
    } else if (action === "browser")
      void tryOpenExternalUrl(link.url, "pull-request").then((opened) => {
        if (!opened) {
          const term = changeRequestTermKind(
            (
              sourceControlClients.findByChangeRequestUrl(link.url) ??
              sourceControlClients.get(undefined)
            ).changeRequest,
          );
          Dialog.alert(
            gt`${select(
              { term },
              {
                mr: "Unable to open MR",
                cr: "Unable to open change request",
                other: "Unable to open PR",
              },
            )}`,
            gt`${select(
              { term },
              {
                mr: "The merge request could not be opened.",
                cr: "The change request could not be opened.",
                other: "The pull request could not be opened.",
              },
            )}`,
          );
        }
      });
    else if (action === "watch" && thread !== null)
      void run(
        gt`Couldn't change watching`,
        watch({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            host: link.host,
            repository: link.repository,
            number: link.number,
            watching: link.watch === undefined,
          },
        }),
      );
    else if (action === "unlink") setLinked(link, false);
  };

  const pullRequestKey =
    canEdit && thread
      ? thread.pullRequests
          .map((link) => `${link.host}/${link.repository}#${link.number}:${link.source}`)
          .join("|")
      : null;

  const markdownMenu =
    pullRequestKey !== null && environmentId && threadId
      ? {
          key: pullRequestKey,
          menu: (href: string): MarkdownFileContextMenu | undefined => {
            const links = appAtomRegistry.get(
              environmentThreadShells.threadShellAtom({ environmentId, threadId }),
            )?.pullRequests;
            const pr = links && sourceControlClients.parseChangeRequestUrl(href)?.link;
            if (!pr) return undefined;
            const source = links.find((link) => threadPullRequestKeysEqual(link, pr))?.source;
            return {
              includeDefaultActions: true,
              actions: [
                !source || source === "stack-dismissed"
                  ? { id: "link-pr", title: gt`Link to thread` }
                  : {
                      id: "unlink-pr",
                      title: source === "stack" ? gt`Dismiss from thread` : gt`Unlink from thread`,
                    },
              ],
            };
          },
          onAction: (href: string, actionId: string) => {
            if (actionId !== "link-pr" && actionId !== "unlink-pr") return false;
            const pr = sourceControlClients.parseChangeRequestUrl(href)?.link;
            if (pr) {
              const { host, repository, number } = pr;
              setLinked({ host, repository, number, url: href }, actionId === "link-pr");
            }
            return true;
          },
        }
      : undefined;

  return { canLink: canEdit, terminology, promptLink, menuActions, onMenuAction, markdownMenu };
}

export type LinkedPullRequestActions = ReturnType<typeof useLinkedPullRequestActions>;
