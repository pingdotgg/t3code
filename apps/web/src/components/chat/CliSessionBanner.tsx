import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { ArchiveIcon, SquareTerminalIcon } from "lucide-react";
import { useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useProjectGroupUpdate } from "~/hooks/useProjectGroupUpdate";
import { useThreadCliSession } from "~/pluginCards/live/liveAtoms";
import { takeOverCliSession } from "~/rpc/cliSessions";
import { useProject, useThreadShell } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { cliSessionRefusal, cliSessionTakeOver } from "../cliSession.logic";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type TakeOverAttempt =
  | { readonly key: string; readonly status: "pending" }
  | { readonly key: string; readonly status: "failed"; readonly message: string };

const SYNC_PROJECT_PREFIX = "cli-sync:";
const KEPT_PROJECTS_KEY = "rucode:cli-sync-kept-projects";
const KeptProjects = Schema.Array(Schema.String);

type ArchiveAttempt =
  | { readonly key: string; readonly status: "pending" }
  | { readonly key: string; readonly status: "failed"; readonly message: string };

/**
 * While another Claude process holds this thread's session, the composer says where it is
 * open and refuses to send, since two writers would fork the conversation. With no live
 * session, a thread in a project the old terminal sync created offers to archive it once.
 */
export function useCliSessionComposer(
  threadRef: ScopedThreadRef,
  turnActive: boolean,
): {
  readonly bannerItem: ComposerBannerStackItem | null;
  readonly sendDisabledReason: string | null;
} {
  const gt = useGT();
  const m = useMessages();
  const session = useThreadCliSession(threadRef.environmentId, threadRef.threadId);
  const takeOver = useAtomCommand(takeOverCliSession, { reportFailure: false });
  const [attempt, setAttempt] = useState<TakeOverAttempt | null>(null);
  const thread = useThreadShell(threadRef);
  const project = useProject(
    thread === null ? null : scopeProjectRef(threadRef.environmentId, thread.projectId),
  );
  const { updateProjectGroup, canOrganizeProjectGroup } = useProjectGroupUpdate();
  const [archiveAttempt, setArchiveAttempt] = useState<ArchiveAttempt | null>(null);
  const [keptProjects, setKeptProjects] = useLocalStorage(KEPT_PROJECTS_KEY, [], KeptProjects);

  if (session === null) {
    if (attempt !== null) setAttempt(null);
    if (
      project === null ||
      !project.id.startsWith(SYNC_PROJECT_PREFIX) ||
      project.archivedAt != null
    ) {
      return { bannerItem: null, sendDisabledReason: null };
    }
    const projectKey = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
    if (keptProjects.includes(projectKey)) return { bannerItem: null, sendDisabledReason: null };

    const member = { environmentId: project.environmentId, id: project.id, environmentLabel: null };
    const currentArchive = archiveAttempt?.key === projectKey ? archiveAttempt : null;
    const archivePending = currentArchive?.status === "pending";
    const runArchive = async () => {
      setArchiveAttempt({ key: projectKey, status: "pending" });
      const result = await updateProjectGroup(
        [member],
        { archived: true },
        gt("Failed to archive project"),
      );
      // Success keeps the button busy until the project reads archived and the notice goes.
      if (result._tag === "Success") return;
      if (isAtomCommandInterrupted(result)) {
        setArchiveAttempt(null);
        return;
      }
      const error = squashAtomCommandFailure(result);
      setArchiveAttempt({
        key: projectKey,
        status: "failed",
        message:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : gt("Couldn't archive the project."),
      });
    };

    return {
      bannerItem: {
        id: `cli-sync-project:${projectKey}`,
        variant: "info",
        group: "attention",
        icon: <ArchiveIcon />,
        title: gt("Terminal sync created this project"),
        description:
          currentArchive?.status === "failed"
            ? currentArchive.message
            : gt(
                "Archive it to hide it from project pickers. Its chats are kept, and Settings › Projects can unarchive it.",
              ),
        actions: (
          <>
            <Button
              size="xs"
              variant="ghost"
              disabled={archivePending || !canOrganizeProjectGroup([member])}
              onClick={() => void runArchive()}
            >
              {archivePending
                ? gt("Archiving…")
                : gt("Archive", { $context: "verb, archives a project" })}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setKeptProjects((kept) => [...kept, projectKey])}
            >
              {gt("Keep", { $context: "verb, keeps a project unarchived" })}
            </Button>
          </>
        ),
      },
      sendDisabledReason: null,
    };
  }

  // A refusal describes the session as it was; a new status or session makes it stale.
  const attemptKey = JSON.stringify([
    threadRef.environmentId,
    threadRef.threadId,
    session.sessionId,
    session.status,
  ]);
  const current = attempt?.key === attemptKey ? attempt : null;
  const inTerminal = session.owner === "terminal";
  const place = inTerminal ? gt("Open in a terminal") : gt("Open in another Claude process");
  const statusLabel =
    session.status === "busy"
      ? gt("working")
      : session.status === "idle"
        ? gt("idle")
        : session.status === "shell"
          ? gt("running a command")
          : null;
  const notes = [
    current?.status === "failed" ? current.message : null,
    turnActive
      ? gt("A turn here is still finishing; restart the terminal session to see it.")
      : null,
    session.backgroundWorkKept
      ? gt("Background work started here is still running and may add to this chat.")
      : null,
  ].filter((note) => note !== null);

  const runTakeOver = async () => {
    setAttempt({ key: attemptKey, status: "pending" });
    const result = await takeOver({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
    // Success keeps the button busy until live state drops the session and the banner goes.
    if (result._tag === "Success") return;
    if (isAtomCommandInterrupted(result)) {
      setAttempt(null);
      return;
    }
    const error = squashAtomCommandFailure(result);
    const refusal = cliSessionRefusal(error);
    setAttempt({
      key: attemptKey,
      status: "failed",
      message:
        refusal !== null
          ? m(refusal)
          : error instanceof Error && error.message.trim().length > 0
            ? error.message
            : gt("Couldn't take over the terminal session."),
    });
  };

  const takeOverState = cliSessionTakeOver(session);
  const pending = current?.status === "pending";
  const bannerItem: ComposerBannerStackItem = {
    id: `cli-session:${session.sessionId}`,
    variant: "info",
    group: "attention",
    icon: <SquareTerminalIcon />,
    title: statusLabel === null ? place : `${place} · ${statusLabel}`,
    description:
      notes.length > 0
        ? notes.join(" ")
        : takeOverState === "available"
          ? gt("Exit it there, or take over here.")
          : gt("Exit it there to continue here."),
  };
  return {
    bannerItem:
      takeOverState === "hidden"
        ? bannerItem
        : {
            ...bannerItem,
            actions: (
              <Button
                size="xs"
                variant="ghost"
                disabled={takeOverState !== "available" || pending}
                onClick={() => void runTakeOver()}
              >
                {pending ? gt("Taking over…") : gt("Take over")}
              </Button>
            ),
          },
    sendDisabledReason: inTerminal
      ? gt("Open in a terminal")
      : gt("Open in another Claude process"),
  };
}
