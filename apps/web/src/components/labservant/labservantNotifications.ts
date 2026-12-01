import {
  findProjectByPath,
  inferProjectTitleFromPath,
} from "@t3tools/client-runtime/state/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type LabServantJobSummary,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { newProjectId } from "../../lib/utils";
import { readProjects } from "../../state/entities";
import { environmentPresentations, environmentSummaries } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
} from "../../threadNotifications";
import { toastManager } from "../ui/toast";
import { settleLabServantFollowUps, type LabServantFollowUp } from "./labservantPage.logic";
import { openLabServant } from "./labservantPanelStore";
import { labservantFeed, type LabServantFeed } from "./labservantState";
import { reportLabServantFailure } from "./labservantUi";

const followUps = new Map<EnvironmentId, Map<string, LabServantFollowUp>>();

/** Runs `followUp` when the job ends `done`; dropped otherwise. */
export function afterLabServantJob(
  environmentId: EnvironmentId,
  jobId: string,
  followUp: LabServantFollowUp,
): void {
  const pending = followUps.get(environmentId) ?? new Map<string, LabServantFollowUp>();
  pending.set(jobId, followUp);
  followUps.set(environmentId, pending);
}

// The panel marks the job it shows, so a toast doesn't repeat what is on screen.
function isJobShown(jobId: string): boolean {
  return document.querySelector(`[data-labservant-job="${CSS.escape(jobId)}"]`) !== null;
}

/** Announces each LabServant job as it finishes, on every server with LabServant on. App-lifetime. */
export function startLabServantNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const watching = new Map<EnvironmentId, () => void>();
  const enabledIds = () => {
    const configs = registry.get(environmentPresentations.serverConfigsAtom);
    return registry
      .get(environmentSummaries.connectedEnvironmentIdsAtom)
      .filter((id) => configs.get(id)?.settings.labservant.enabled === true);
  };
  const sync = () => {
    const ids = new Set(enabledIds());
    for (const [id, stop] of watching) {
      if (ids.has(id)) continue;
      watching.delete(id);
      stop();
    }
    for (const id of ids) {
      if (watching.has(id)) continue;
      let seen: LabServantFeed | null = null;
      watching.set(
        id,
        registry.subscribe(
          labservantFeed({ environmentId: id, input: {} }),
          (result) => {
            const feed = AsyncResult.getOrElse(result, () => null);
            if (feed === null || feed === seen) return;
            seen = feed;
            settleFollowUps(registry, id, feed);
            if (feed.finished !== null) announce(router, registry, id, feed.finished);
          },
          { immediate: true },
        ),
      );
    }
  };
  sync();
  const unsubscribe = [
    registry.subscribe(environmentSummaries.connectedEnvironmentIdsAtom, sync),
    registry.subscribe(environmentPresentations.serverConfigsAtom, sync),
  ];
  return () => {
    for (const stop of unsubscribe) stop();
    for (const stop of watching.values()) stop();
    watching.clear();
  };
}

// A finished job is also read from the snapshot, so a follow-up still runs when `jobFinished`
// arrived while this client was disconnected.
function settleFollowUps(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  { snapshot, finished }: LabServantFeed,
): void {
  const pending = followUps.get(environmentId);
  if (pending === undefined || !snapshot.enabled) return;
  const jobs = finished === null ? snapshot.jobs : [finished, ...snapshot.jobs];
  for (const { jobId, followUp, job } of settleLabServantFollowUps(pending, jobs)) {
    pending.delete(jobId);
    if (job.status !== "done") continue;
    const environment = snapshot.environments.find((candidate) => candidate.id === job.target);
    void runFollowUp(registry, environmentId, followUp, environment?.path ?? null);
  }
}

function announce(
  router: AnyRouter,
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  job: LabServantJobSummary,
): void {
  const settings = registry.get(environmentPresentations.serverConfigsAtom).get(environmentId)
    ?.settings.labservant;
  const looking = document.visibilityState === "visible" && document.hasFocus();
  if (looking && isJobShown(job.id)) return;
  const done = job.status === "done";
  const title =
    job.status === "done"
      ? m(msg("{title} finished", { title: job.title }))
      : job.status === "cancelled"
        ? m(msg("{title} stopped", { title: job.title }))
        : m(msg("{title} failed", { title: job.title }));
  const body = done ? (job.summary ?? "") : (job.error ?? job.summary ?? "");
  const open = () => openLabServant(router, { env: environmentId, view: "jobs", job: job.id });
  const notify = settings?.notifyOnJobEnd !== false;
  const mode = getClientSettings().notificationMode;
  if (notify && hasNotificationSound(mode)) {
    void playNotificationSound(done ? "completion" : "input", () =>
      hasNotificationSound(getClientSettings().notificationMode),
    );
  }
  if (looking) {
    const toastId = toastManager.add({
      type: done ? "success" : job.status === "cancelled" ? "info" : "error",
      title,
      ...(body === "" ? {} : { description: body }),
      data: { hideCopyButton: done },
      actionProps: {
        children: m(msg("Show job")),
        onClick: () => {
          toastManager.close(toastId);
          open();
        },
      },
    });
    return;
  }
  if (
    !notify ||
    !hasDesktopNotifications(mode) ||
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  try {
    const notification = new Notification(title, {
      body,
      tag: `labservant:${environmentId}:${job.id}`,
      silent: true,
    });
    notification.addEventListener("click", () => {
      notification.close();
      window.focus();
      open();
    });
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
  }
}

const FOLLOW_UP = { label: "labservant follow-up", reportFailure: false, reportDefect: true };

async function runFollowUp(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  followUp: LabServantFollowUp,
  path: string | null,
): Promise<void> {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
  if (followUp.kind === "archive-project") {
    const result = await runAtomCommand(
      registry,
      projectEnvironment.update,
      {
        environmentId,
        input: { projectId: followUp.projectId, archived: true },
      },
      FOLLOW_UP,
    );
    return reportLabServantFailure(m(msg("Failed to archive project")), result);
  }
  if (path === null) return;
  const existing = findProjectByPath(
    readProjects().filter((project) => project.environmentId === environmentId),
    path,
  );
  if (existing !== undefined) {
    if (existing.archivedAt == null) return;
    const result = await runAtomCommand(
      registry,
      projectEnvironment.update,
      {
        environmentId,
        input: { projectId: existing.id, archived: false },
      },
      FOLLOW_UP,
    );
    return reportLabServantFailure(m(msg("Failed to unarchive project")), result);
  }
  const result = await runAtomCommand(
    registry,
    projectEnvironment.create,
    {
      environmentId,
      input: {
        projectId: newProjectId(),
        title: inferProjectTitleFromPath(path),
        workspaceRoot: path,
        createWorkspaceRootIfMissing: false,
        defaultModelSelection: null,
      },
    },
    FOLLOW_UP,
  );
  reportLabServantFailure(m(msg("T3 Code could not add the project.")), result);
}
