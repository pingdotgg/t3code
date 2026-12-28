import {
  buildAndroidDirectShareTargets,
  buildProjectShareTargetDonation,
  buildThreadShareTargetDonation,
  createShareTargetDonationTracker,
  type ShareTargetDonation,
} from "@t3tools/client-runtime/incoming-share-target";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ShareTargetItem } from "app-t3platform";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentProjects,
  environmentThreadShells,
  onThreadMessageSent,
} from "../../state/threads.ts";

const SYNC_DEBOUNCE_MS = 1_000;
const MIN_DONATION_INTERVAL_MS = 60_000;

const donationTracker = createShareTargetDonationTracker({
  minIntervalMs: MIN_DONATION_INTERVAL_MS,
});

function toNativeItem(donation: ShareTargetDonation): ShareTargetItem {
  return {
    id: donation.id,
    title: donation.title,
    subtitle: donation.subtitle,
    kind: donation.kind,
    monogram: donation.monogram,
    avatarSeed: donation.avatarSeed,
  };
}

function environmentLabelFor(environmentId: EnvironmentId): string {
  return (
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.entry.target
      .label ?? ""
  );
}

function submitDonation(donation: ShareTargetDonation): void {
  if (Platform.OS !== "ios") return;
  const decision = donationTracker.recordInteraction(donation, Date.now());
  if (!decision.donate) return;
  const platform = t3Platform();
  try {
    if (decision.deleteFirst) {
      platform.removeShareTargets([donation.id]);
    }
    platform.donateShareTarget(toNativeItem(donation));
  } catch {}
}

/** Donates a real thread interaction (send, create, share landing) to iOS Share Sheet suggestions. */
export function donateThreadShareTarget(ref: ScopedThreadRef, fallbackTitle?: string): void {
  if (Platform.OS !== "ios") return;
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const project =
    shell === null
      ? undefined
      : appAtomRegistry
          .get(environmentProjects.projectsAtom)
          .find(
            (entry) => entry.environmentId === ref.environmentId && entry.id === shell.projectId,
          );
  const title = shell?.title ?? fallbackTitle ?? "";
  const donation = buildThreadShareTargetDonation({
    environmentId: ref.environmentId,
    threadId: ref.threadId,
    title,
    ...(project?.title ? { projectTitle: project.title } : {}),
    environmentLabel: environmentLabelFor(ref.environmentId),
    fallbackTitle: m(msg({ context: "fallback name for an untitled thread" })`Thread`),
  });
  submitDonation(donation);
}

/** Donates a real project interaction (new chat created, share landing) to iOS Share Sheet suggestions. */
export function donateProjectShareTarget(ref: ScopedProjectRef, fallbackTitle?: string): void {
  if (Platform.OS !== "ios") return;
  const project = appAtomRegistry.get(environmentProjects.projectAtom(ref));
  const title = project?.title ?? fallbackTitle ?? "";
  const donation = buildProjectShareTargetDonation({
    environmentId: ref.environmentId,
    projectId: ref.projectId,
    title,
    environmentLabel: environmentLabelFor(ref.environmentId),
    fallbackTitle: m(msg("Project")),
  });
  submitDonation(donation);
}

interface LiveShareTargetsSnapshot {
  readonly catalogReady: boolean;
  readonly threads: ReadonlyArray<{
    readonly donation: ShareTargetDonation;
    readonly updatedAt: string;
  }>;
  readonly projects: ReadonlyArray<ShareTargetDonation>;
}

const liveShareTargetsAtom = Atom.make((get): LiveShareTargetsSnapshot => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const projects = get(environmentProjects.projectsAtom);
  const projectTitles = new Map(
    projects.map((project) => [`${project.environmentId}/${project.id}`, project.title]),
  );
  const threadFallback = m(msg({ context: "fallback name for an untitled thread" })`Thread`);
  const projectFallback = m(msg("Project"));

  const threads = filterSearchableThreads(get(environmentThreadShells.threadShellsAtom))
    .filter((thread) => catalog.entries.has(thread.environmentId))
    .toSorted((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""))
    .slice(0, 50)
    .map((thread) => {
      const projectTitle = projectTitles.get(`${thread.environmentId}/${thread.projectId}`);
      return {
        updatedAt: thread.updatedAt ?? "",
        donation: buildThreadShareTargetDonation({
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          ...(projectTitle ? { projectTitle } : {}),
          environmentLabel: presentations.get(thread.environmentId)?.entry.target.label ?? "",
          fallbackTitle: threadFallback,
        }),
      };
    });

  const pickableProjects = projects.flatMap((project) => {
    if (!catalog.entries.has(project.environmentId) || !isPickableProjectMember(project)) return [];
    return [
      buildProjectShareTargetDonation({
        environmentId: project.environmentId,
        projectId: project.id,
        title: project.title,
        environmentLabel: presentations.get(project.environmentId)?.entry.target.label ?? "",
        fallbackTitle: projectFallback,
      }),
    ];
  });

  return {
    catalogReady: catalog.isReady,
    threads,
    projects: pickableProjects,
  };
}).pipe(Atom.withLabel("nitro:live-share-targets"));

/**
 * Keeps OS share-sheet targets fresh:
 * - iOS: prunes deleted Siri donations, updates renamed ones, and refreshes tracked threads when
 *   new replies arrive (never bulk-donating untouched threads on startup).
 * - Android: publishes the budgeted Direct Share targets list via `setDirectShareTargets`.
 */
export function installShareTargetsRuntime(): () => void {
  const platform = t3Platform();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastAndroidJson: string | undefined;
  const lastUpdatedAtByThreadId = new Map<string, string>();
  let seededReplies = false;

  const sync = () => {
    timer = undefined;
    const snapshot = appAtomRegistry.get(liveShareTargetsAtom);
    if (!snapshot.catalogReady) return;

    if (Platform.OS === "android") {
      const selected = buildAndroidDirectShareTargets({
        threads: snapshot.threads.map((entry) => entry.donation),
        projects: snapshot.projects,
      }).map(toNativeItem);
      const json = JSON.stringify(selected);
      if (json === lastAndroidJson) return;
      lastAndroidJson = json;
      try {
        platform.setDirectShareTargets(selected);
      } catch {}
      return;
    }

    if (Platform.OS !== "ios") return;

    const liveById = new Map<string, ShareTargetDonation>();
    for (const entry of snapshot.threads) {
      liveById.set(entry.donation.id, entry.donation);
    }
    for (const project of snapshot.projects) {
      liveById.set(project.id, project);
    }

    const nowMs = Date.now();
    const { removedIds, updated } = donationTracker.reconcile(liveById, nowMs);
    if (removedIds.length > 0) {
      try {
        platform.removeShareTargets([...removedIds]);
      } catch {}
    }
    for (const donation of updated) {
      try {
        platform.donateShareTarget(toNativeItem(donation));
      } catch {}
    }

    // Refresh donations when a live reply updates a thread the user already interacted with.
    if (!seededReplies) {
      for (const entry of snapshot.threads) {
        lastUpdatedAtByThreadId.set(entry.donation.id, entry.updatedAt);
      }
      seededReplies = true;
      return;
    }
    for (const entry of snapshot.threads) {
      const previousUpdatedAt = lastUpdatedAtByThreadId.get(entry.donation.id);
      lastUpdatedAtByThreadId.set(entry.donation.id, entry.updatedAt);
      if (
        previousUpdatedAt !== undefined &&
        entry.updatedAt !== "" &&
        entry.updatedAt !== previousUpdatedAt &&
        donationTracker.has(entry.donation.id)
      ) {
        submitDonation(entry.donation);
      }
    }
  };

  const unsubscribe = appAtomRegistry.subscribe(liveShareTargetsAtom, () => {
    timer ??= setTimeout(sync, SYNC_DEBOUNCE_MS);
  });
  const stopMessageSent = onThreadMessageSent((ref) => {
    donateThreadShareTarget(ref);
  });
  timer = setTimeout(sync, SYNC_DEBOUNCE_MS);

  return () => {
    unsubscribe();
    stopMessageSent();
    if (timer !== undefined) clearTimeout(timer);
  };
}
