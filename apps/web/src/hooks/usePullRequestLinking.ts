import type {
  EnvironmentId,
  ScopedThreadRef,
  ThreadPullRequestKey,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  planThreadPullRequestMutation,
  threadPullRequestLinkMode,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  getSourceControlClientsRevision,
  sourceControlClients,
  sourceControlClientsForEnvironment,
  subscribeSourceControlClients,
} from "@t3tools/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import { useSyncExternalStore } from "react";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";

// A primitive mode prevents unchanged status pushes from re-rendering every link.
const linkModeAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) =>
    threadPullRequestLinkMode(
      environmentId === null
        ? undefined
        : get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities,
    ),
  ).pipe(Atom.withLabel("pull-request-link-mode")),
);

function findSavedPullRequestLink(
  thread: { readonly pullRequests?: readonly ThreadPullRequestLink[] } | null,
  url: string,
  parsed: ThreadPullRequestKey | undefined,
): ThreadPullRequestLink | undefined {
  if (thread === null) return undefined;
  const visible = visibleThreadPullRequests(thread.pullRequests ?? []);
  if (parsed !== undefined) {
    return visible.find((entry) => threadPullRequestKeysEqual(entry, parsed));
  }
  const fallback = sourceControlClients.parseChangeRequestUrl(url)?.link;
  return visible.find(
    (entry) =>
      entry.url === url || (fallback !== undefined && threadPullRequestKeysEqual(entry, fallback)),
  );
}

export function usePullRequestLinking(environmentId: EnvironmentId | null | undefined) {
  useSyncExternalStore(subscribeSourceControlClients, getSourceControlClientsRevision);
  const mode = useAtomValue(linkModeAtom(environmentId ?? null));
  const link = useAtomCommand(threadEnvironment.linkPullRequest, { reportFailure: false });
  const unlink = useAtomCommand(threadEnvironment.unlinkPullRequest, { reportFailure: false });
  const clients = sourceControlClientsForEnvironment(environmentId);
  const canLink = (url: string) =>
    mode !== "unsupported" && clients.parseChangeRequestUrl(url) !== null;
  const isLinked = (
    thread: { readonly pullRequests?: readonly ThreadPullRequestLink[] } | null,
    url: string,
  ) => {
    if (thread === null || mode === "unsupported") return false;
    const parsed = clients.parseChangeRequestUrl(url)?.link;
    return findSavedPullRequestLink(thread, url, parsed) !== undefined;
  };
  const changeLink = async (threadRef: ScopedThreadRef, url: string, linked: boolean) => {
    const parsed = sourceControlClientsForEnvironment(
      threadRef.environmentId,
    ).parseChangeRequestUrl(url)?.link;
    const saved =
      parsed === undefined && !linked
        ? findSavedPullRequestLink(readThreadShell(threadRef), url, undefined)
        : undefined;
    const reference =
      parsed !== undefined
        ? { ...parsed, url }
        : saved !== undefined
          ? {
              host: saved.host,
              repository: saved.repository,
              number: saved.number,
              url: saved.url,
            }
          : undefined;
    if (
      reference === undefined ||
      threadRef.environmentId !== environmentId ||
      (linked && !canLink(url))
    )
      throw new Error(m(msg("The pull request is not available in this environment.")));
    const mutation = planThreadPullRequestMutation({
      capabilities: appAtomRegistry.get(environmentServerConfigsAtom).get(threadRef.environmentId)
        ?.environment.capabilities,
      threadId: threadRef.threadId,
      reference,
      linked,
    });
    if (mutation === null)
      throw new Error(m(msg("This environment does not support linking this pull request.")));
    const result = await (mutation.type === "thread.pull-request.link"
      ? link({ environmentId: threadRef.environmentId, input: mutation.input })
      : unlink({ environmentId: threadRef.environmentId, input: mutation.input }));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) throw new Error(m(msg("Link update interrupted.")));
      throw squashAtomCommandFailure(result);
    }
  };
  return { mode, canLink, isLinked, changeLink };
}
