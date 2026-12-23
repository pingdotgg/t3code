import { use } from "react";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { DelegatedThreadPill, DelegationContext } from "./DelegatedThreadPill";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";
import {
  formatHostedThreadLink,
  guessThreadLinkRef,
  threadLinkCandidates,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";
import { unknownThreadLinkLabel } from "@t3tools/shared/threadLinksCopy";
import { resolveLinkedThreadOpen } from "@t3tools/client-runtime/linked-thread";

import { configuredHostedAppUrl } from "../../hostedPairing";
import { useThreadRefs } from "../../state/entities";
import { readPreparedConnection } from "../../state/session";
import { useEnvironmentConnected, useEnvironmentSaved } from "../../state/environments";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openLinkedThreadRead } from "../../lib/sideChatPane";
import { useLinkedEnvironmentLabel } from "../../state/peerLinks";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { UnresolvedChip } from "../contextChipParts";
import { ThreadContextChip } from "../ThreadContextChip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Origins whose thread routes show as chips: this page's, the hosted app's, the message's server's. */
export const threadLinkOrigins = (environmentId: EnvironmentId | null) => [
  window.location.origin,
  configuredHostedAppUrl(),
  ...(environmentId ? [readPreparedConnection(environmentId)?.httpBaseUrl ?? ""] : []),
];

const NO_THREAD_SHELL = Atom.make<EnvironmentThreadShell | null>(null);
const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title;
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;

function useThreadLinkShellSummary(ref: ScopedThreadRef | null) {
  const shellAtom =
    ref === null ? NO_THREAD_SHELL : environmentThreadShells.quietThreadShellAtom(ref);
  const title = useAtomValue(shellAtom, selectShellTitle);
  const projectId = useAtomValue(shellAtom, selectShellProjectId);
  return title === null ? null : { title, projectId };
}

/** `label` is the link's written text; an autolink has none. */
interface MarkdownThreadLinkProps {
  readonly environmentId: EnvironmentId;
  /** The thread the link is written in; a linked environment's thread can open in its right panel. */
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly link: ThreadLink;
  readonly label: string | null;
}

export function MarkdownThreadLink(props: MarkdownThreadLinkProps) {
  const delegation = use(DelegationContext);
  if (delegation) {
    for (const ref of threadLinkCandidates(props.link, props.environmentId)) {
      const child = delegation.byChild.get(scopedThreadKey(ref));
      if (child)
        return <DelegatedThreadPill delegation={delegation} child={child} label={props.label} />;
    }
  }
  return <RegularThreadLink {...props} />;
}

function RegularThreadLink(props: MarkdownThreadLinkProps) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const panelRef = props.threadRef ?? null;
  const candidates = threadLinkCandidates(props.link, props.environmentId);
  const writtenRef = candidates[0]!;
  const written = useThreadLinkShellSummary(writtenRef);
  const saved = useEnvironmentSaved(writtenRef.environmentId);
  const connected = useEnvironmentConnected(writtenRef.environmentId);
  // A thread on a machine this client is not connected to still reads through the one that links to it.
  const linkedLabel = useLinkedEnvironmentLabel(
    connected || writtenRef.environmentId === props.environmentId ? null : props.environmentId,
    writtenRef.environmentId,
  );
  // A shell cached from an earlier connection does not make the thread open there now.
  const linked =
    resolveLinkedThreadOpen({
      environmentId: writtenRef.environmentId,
      viaEnvironmentId: props.environmentId,
      own: saved ? { connected } : undefined,
      linked: linkedLabel !== undefined,
    }) === "linked";
  const reachable = saved && !linked;
  const lookup = useEnvironmentQuery(
    written === null && reachable
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId: writtenRef.environmentId,
          input: { threadIds: candidates.map((ref) => ref.threadId) },
        })
      : null,
  );
  const settled = lookup.isSuccess && !lookup.isPending;
  const target =
    written !== null
      ? { ref: writtenRef, metadata: written }
      : (candidates.flatMap((ref) => {
          const metadata = lookup.data?.[ref.threadId];
          return metadata ? [{ ref, metadata }] : [];
        })[0] ?? null);
  const missing = target === null && (settled || !reachable);
  const guess = missing && props.link.environmentId === null;
  const refs = useThreadRefs(guess);
  const remoteRef = guess
    ? guessThreadLinkRef(
        props.link,
        refs.filter((ref) => ref.environmentId !== writtenRef.environmentId),
      )
    : null;
  const remote = useThreadLinkShellSummary(remoteRef);
  const resolved = target ?? (remoteRef && remote ? { ref: remoteRef, metadata: remote } : null);
  if (linked && linkedLabel !== undefined) {
    const knownTitle = props.label ?? written?.title ?? null;
    const title = knownTitle ?? gt`Thread on ${{ label: linkedLabel }}`;
    return (
      <SharedTooltipTrigger
        render={
          <ContextChip
            kind="thread"
            render={
              <button
                type="button"
                {...trigger(
                  (intent) =>
                    openLinkedThreadRead({
                      panelRef,
                      target: {
                        viaEnvironmentId: props.environmentId,
                        ...writtenRef,
                        label: linkedLabel,
                        title: knownTitle,
                      },
                      intent,
                      navigate,
                    }),
                  // Outside a thread there is no panel to read it in.
                  { panel: panelRef !== null },
                )}
              />
            }
            aria-label={gt`Thread, ${{ title }}`}
            data-markdown-copy={formatHostedThreadLink(writtenRef, title, configuredHostedAppUrl())}
          >
            <MessagesSquareIcon />
            <ContextChipLabel>{title}</ContextChipLabel>
          </ContextChip>
        }
        label={gt`Read the thread on ${{ label: linkedLabel }}`}
      />
    );
  }
  if (missing && resolved === null) {
    const unknown = unknownThreadLinkLabel(props.link, props.environmentId, messages);
    return <UnresolvedChip label={props.label ?? unknown} tooltip={unknown} />;
  }
  const ref = resolved?.ref ?? writtenRef;
  const title = resolved?.metadata.title.trim() || props.label || gt`Thread`;
  return (
    <ThreadContextChip
      record={{ ...ref, title }}
      projectId={resolved?.metadata.projectId ?? null}
      copyMarkdown={formatHostedThreadLink(ref, title, configuredHostedAppUrl())}
    />
  );
}
