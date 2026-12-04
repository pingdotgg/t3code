import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

import type { OpenPreviewMutation } from "./browser/openFileInPreview";
import type { ClosedView, ClosedViewEntry } from "./closedViewStore";
import { readClosedTabAnchors } from "./closedViewStore";
import { openPreviewSession } from "./components/preview/openPreviewSession";
import {
  findLayoutPane,
  findLayoutTab,
  findLayoutTabByContent,
  layoutTabContentKey,
  type LayoutTabContent,
} from "./layout/layoutModel";
import { useLayoutStore } from "./layout/layoutStore";
import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import type { ThreadRouteTarget } from "./threadRoutes";
import {
  rightPanelHostRef,
  type RightPanelSurface,
  selectThreadRightPanelState,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

export interface ReopenOwnerState {
  environmentKnown: boolean;
  catalogReady: boolean;
  ownerExists: boolean;
  /** False only for a side chat tab whose thread is gone, or a workflow run gone from its list. */
  sideChatExists: boolean;
  shellLive: boolean;
  panel: ThreadRightPanelState;
}

export function planNextReopen(
  entries: readonly ClosedViewEntry[],
  ownerState: (entry: ClosedViewEntry) => ReopenOwnerState,
): { drop: ClosedViewEntry[]; restore: ClosedViewEntry | null } {
  const drop: ClosedViewEntry[] = [];
  for (const entry of entries) {
    const owner = ownerState(entry);
    if (!owner.environmentKnown) {
      if (!owner.catalogReady) break;
      drop.push(entry);
      continue;
    }
    if (!owner.ownerExists || !owner.sideChatExists) {
      if (owner.shellLive) continue;
      break;
    }
    const alreadyOpen =
      entry.kind === "chat" || entry.kind === "page"
        ? findLayoutTabByContent(useLayoutStore.getState().layout, closedTabContent(entry)) !== null
        : entry.kind === "panel-tab"
          ? owner.panel.isOpen && owner.panel.surfaces.some((s) => s.id === entry.surface.id)
          : owner.panel.surfaces.some(
              (s) => s.kind === "preview" && s.resourceId === entry.snapshot.tabId,
            );
    if (alreadyOpen) {
      drop.push(entry);
      continue;
    }
    return { drop, restore: entry };
  }
  return { drop, restore: null };
}

export function closedChatTarget(view: Extract<ClosedView, { kind: "chat" }>): ThreadRouteTarget {
  const promoted = view.draftId
    ? useComposerDraftStore.getState().getPromotedDraftRedirect(view.draftId)
    : null;
  return view.draftId && !promoted
    ? { kind: "draft", draftId: view.draftId }
    : { kind: "server", threadRef: promoted ?? view.threadRef };
}

function closedTabContent(view: Extract<ClosedView, { kind: "chat" | "page" }>): LayoutTabContent {
  if (view.kind === "chat") return { kind: "chat", target: closedChatTarget(view) };
  return { kind: view.page, ...(view.href === undefined ? {} : { href: view.href }) };
}

function resolveClosedTabAnchor(key: string) {
  const prefix = "chat:draft:";
  if (!key.startsWith(prefix)) return key;
  const promoted = useComposerDraftStore
    .getState()
    .getPromotedDraftRedirect(DraftId.make(key.slice(prefix.length)));
  return promoted
    ? layoutTabContentKey({ kind: "chat", target: { kind: "server", threadRef: promoted } })
    : key;
}

export function pullRequestsSearchForRestore<S extends object>(
  preferences: S,
  selected: RightPanelSurface | null,
) {
  if (selected?.kind !== "pull-request") return preferences;
  return {
    ...preferences,
    repository: selected.repository,
    number: selected.number,
    selectedProjectId: selected.projectId as ProjectId,
    ...(selected.host === undefined ? {} : { selectedHost: selected.host }),
    ...(selected.environmentId === undefined
      ? {}
      : { selectedEnvironmentId: selected.environmentId as EnvironmentId }),
  };
}

export function issuesSearchForRestore<S extends object>(
  preferences: S,
  selected: RightPanelSurface | null,
) {
  if (selected?.kind !== "issue") return preferences;
  return {
    ...preferences,
    ...(selected.environmentId === undefined
      ? {}
      : { selectedEnvironmentId: selected.environmentId as EnvironmentId }),
    selectedProjectId: selected.projectId as ProjectId,
    ...(selected.host === undefined ? {} : { selectedHost: selected.host }),
    tracker: selected.tracker,
    scope: selected.scope,
    key: selected.key,
  };
}

export async function reopenClosedView(
  view: ClosedView,
  options: {
    openPreview: OpenPreviewMutation;
    workspaceAvailable: boolean;
  },
): Promise<boolean> {
  const panels = useRightPanelStore.getState();
  const ref = view.threadRef;

  if (view.kind === "chat" || view.kind === "page") {
    const store = useLayoutStore.getState();
    const content = closedTabContent(view);
    const anchors = readClosedTabAnchors(view.anchors);
    const beforeKeys = anchors?.before.map(resolveClosedTabAnchor) ?? [];
    const afterKeys = anchors?.after.map(resolveClosedTabAnchor) ?? [];
    const savedPane = findLayoutPane(store.layout, view.paneId)?.pane;
    const anchor = savedPane
      ? null
      : [...afterKeys, ...beforeKeys]
          .map((key) =>
            findLayoutTab(store.layout, (tab) => layoutTabContentKey(tab.content) === key),
          )
          .find((location) => location !== null);
    const pane = savedPane ?? anchor?.pane;
    if (pane) {
      const liveIndices = new Map(
        pane.tabs.map((tab, index) => [layoutTabContentKey(tab.content), index]),
      );
      const after = afterKeys.find((key) => liveIndices.has(key));
      const before = beforeKeys.find((key) => liveIndices.has(key));
      const index =
        after !== undefined
          ? liveIndices.get(after)!
          : before !== undefined
            ? liveIndices.get(before)! + 1
            : view.index;
      store.placeContent(content, { kind: "pane", paneId: pane.id, index });
    } else store.openTab(content, { placement: "active-pane" });
    return true;
  }

  if (view.kind === "browser") {
    const url = view.snapshot.navStatus._tag === "Idle" ? undefined : view.snapshot.navStatus.url;
    const result = await openPreviewSession({
      openPreview: options.openPreview,
      threadRef: ref,
      ...(url === undefined ? {} : { url }),
      ...(view.snapshot.viewport === undefined ? {} : { viewport: view.snapshot.viewport }),
      ...(view.snapshot.profileId === undefined ? {} : { profileId: view.snapshot.profileId }),
      ...(view.snapshot.zoomFactor === undefined ? {} : { zoomFactor: view.snapshot.zoomFactor }),
      ...(view.snapshot.colorScheme === undefined
        ? {}
        : { colorScheme: view.snapshot.colorScheme }),
    });
    if (result._tag === "Failure") return false;
    panels.openBrowser(ref, result.value.tabId);
    return true;
  }
  const surface = view.surface;
  if (
    !options.workspaceAvailable &&
    (surface.kind === "files" || (surface.kind === "file" && !surface.attachment))
  )
    return false;
  switch (surface.kind) {
    case "preview":
      if (surface.resourceId !== null) return false;
      panels.openBrowser(ref, null);
      break;
    case "file":
      if (surface.attachment) panels.openAttachment(ref, surface.attachment);
      else {
        panels.openFile(ref, surface.relativePath, surface.revealLine ?? undefined);
        if (typeof surface.folderTrail === "string") {
          panels.navigateFolder(ref, surface.id, surface.relativePath, surface.folderTrail);
        }
      }
      break;
    case "files": {
      const rootAlreadyExists = selectThreadRightPanelState(
        panels.byThreadKey,
        rightPanelHostRef(ref),
      ).surfaces.some((current) => current.kind === "files");
      panels.open(ref, "files");
      if (!rootAlreadyExists && typeof surface.folderTrail === "string") {
        panels.navigateFolder(ref, surface.id, "", surface.folderTrail);
      }
      break;
    }
    case "device":
      if (surface.target) {
        panels.openDevice(ref, surface.target);
        if (surface.title) panels.renameDevice(ref, surface.id, surface.title);
      } else panels.open(ref, "device");
      break;
    case "pull-request":
      panels.openPullRequest(ref, surface);
      break;
    case "issue":
      panels.openIssue(ref, surface);
      break;
    case "thread":
      panels.openThread(ref, surface.threadId);
      break;
    case "linked-thread":
      panels.openLinkedThread(ref, surface);
      break;
    case "workflow-run":
      return false;
    default:
      panels.open(ref, surface.kind);
  }
  return true;
}
