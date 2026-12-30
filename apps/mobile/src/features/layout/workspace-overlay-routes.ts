/**
 * Root routes listed as presented over the workspace, including ones that are plain cards on
 * Android but still sit above the workspace there.
 */
const LISTED_OVERLAY_ROUTES: ReadonlySet<string> = new Set([
  "PullRequestReview",
  "PullRequestInlineComment",
  "ConnectOnboarding",
  "Connections",
  "ConnectionsNew",
  "GitBranches",
  "GitCommit",
  "GitConfirm",
  "GitOverview",
  "NewTaskProject",
  "NewTaskFiles",
  "NewTaskFile",
  "NewTaskAttachment",
  "NewTaskThreadSettings",
  "AddProject",
  "AddProjectRepository",
  "AddProjectDestination",
  "AddProjectLocal",
  "AddProjectNew",
  "NewTaskEnvironment",
  "NewTaskBranch",
  "NewTaskRepositories",
  "SettingsLegal",
  "SettingsAuth",
  "SettingsWaitlist",
  "ThreadAgents",
  "ThreadBackgroundWork",
  "ThreadGuestShare",
  "ThreadShareSnapshot",
  "ThreadTeammateHandoff",
  "Handoffs",
  "ThreadHandoff",
  "ThreadPullRequests",
  "ThreadQueue",
  "ThreadReviewComment",
  "ThreadDevicePreview",
  "ThreadBrowserPreview",
  "ThreadSettingsSheet",
  "WorkflowStep",
]);

// Every route whose `presentation` is a sheet or modal, read from the root stack's config once.
let presentedRoutes: ReadonlySet<string> = new Set();

export function registerPresentedRoutes(names: Iterable<string>) {
  presentedRoutes = new Set(names);
}

/** Whether a root route is presented over the workspace (a sheet or modal). */
export function isWorkspaceOverlayRoute(name: string) {
  return LISTED_OVERLAY_ROUTES.has(name) || presentedRoutes.has(name);
}

/** The routes that make up the workspace, up to the first sheet or modal above it. */
export function workspaceRoutesOf<Route extends { readonly name: string }>(
  routes: readonly Route[],
  isOverlay: (name: string) => boolean = isWorkspaceOverlayRoute,
) {
  const firstOverlay = routes.findIndex((route) => isOverlay(route.name));
  return {
    workspace: firstOverlay < 0 ? routes : routes.slice(0, firstOverlay),
    overlays: firstOverlay < 0 ? [] : routes.slice(firstOverlay),
  };
}

/**
 * The workspace a tab opens over, and what stays on top of it: only sheets and modals on a tab
 * switch, so listed pages leave with the old tab; every listed route with `keepPages`.
 */
export function workspaceTabRoutesOf<Route extends { readonly name: string }>(
  routes: readonly Route[],
  keepPages = false,
) {
  return workspaceRoutesOf(
    routes,
    keepPages ? isWorkspaceOverlayRoute : (name) => presentedRoutes.has(name),
  );
}
