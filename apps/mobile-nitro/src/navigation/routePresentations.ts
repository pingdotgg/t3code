import type { SettingsRoutes, TabStackRoutes } from "../routes.ts";
import type { SheetStackNavigationOptions } from "./createSheetStackNavigator.tsx";

type Options = Pick<
  SheetStackNavigationOptions,
  "presentation" | "sheetDetents" | "sheetFitsContent"
>;

/** apps/mobile's sheetRoute on iOS: opens at `detent` and expands to full height. */
const sheet = (detent: number): Options => ({
  presentation: "formSheet",
  sheetDetents: [detent, 1],
});
/**
 * A sheet for a form or a few rows, which Android shrinks to them. Not for a page the user filters,
 * writes long text in, or follows as it grows: the sheet would move while they do.
 */
const fitted = (...sheetDetents: readonly number[]): Options => ({
  presentation: "formSheet",
  sheetDetents,
  sheetFitsContent: true,
});
const modal: Options = { presentation: "fullScreenModal" };

/** The routes apps/mobile presents (Stack.tsx); every other route is pushed. */
const presentations: Partial<Record<keyof TabStackRoutes | keyof SettingsRoutes, Options>> = {
  PullRequestFiles: sheet(0.6),
  PullRequestReviewers: sheet(0.75),
  PullRequestLabels: sheet(0.75),
  PullRequestFilterSearch: sheet(0.75),
  PullRequestInlineComment: sheet(0.75),
  PullRequestReview: sheet(0.75),
  PullRequestEdit: sheet(0.75),
  NewIssue: sheet(0.75),
  IssueEdit: sheet(0.75),
  IssueLabels: sheet(0.75),
  IssueAssignees: sheet(0.75),
  IssueFilterSearch: sheet(0.75),
  ThreadReviewComment: sheet(0.55),
  // apps/mobile draws this as a sheet over its terminal.
  ThreadTerminalOutput: sheet(0.75),
  ThreadAgents: { ...fitted(0.5, 1), presentation: "inspectorSheet" },
  WorkflowStep: sheet(0.6),
  ThreadBackgroundWork: sheet(0.82),
  ThreadGuestShare: fitted(0.5, 1),
  ThreadShareSnapshot: sheet(0.9),
  ThreadTeammateHandoff: sheet(0.75),
  Handoffs: sheet(0.9),
  ThreadHandoff: fitted(0.6, 1),
  ThreadWorkspace: fitted(0.62, 1),
  NativeChildWork: fitted(0.65, 1),
  ThreadGroupEdit: fitted(0.75, 1),
  ThreadArrangement: modal,
  LinkedThread: sheet(0.9),
  GitOverview: fitted(0.55, 1),
  ThreadPullRequests: fitted(0.55, 1),
  GitCommit: sheet(0.8),
  GitBranches: sheet(0.55),
  // apps/mobile caps this sheet at 0.7 instead of full height.
  GitConfirm: fitted(0.55, 0.7),
  ConnectOnboarding: fitted(0.6, 1),
  McpApp: modal,
  // apps/mobile's immersive full-width routes: the browser and device viewers draw their own bar.
  ThreadBrowserPreview: modal,
  ThreadDevicePreview: modal,
  ThreadLocalPreview: modal,
  // apps/mobile previews images in QuickLook, a full-screen modal.
  ImagePreview: modal,
  VoiceModels: sheet(0.75),
  CloudVoice: fitted(0.75, 1),
  // A long form, so it opens at full height.
  McpServer: fitted(1),
  SourceControlCredential: fitted(1),
  WritingInstructions: { presentation: "formSheet", sheetDetents: [1] },
  ThemeEditor: { presentation: "formSheet", sheetDetents: [1] },
  CustomModel: fitted(1),
  ProviderSecret: fitted(0.75, 1),
  ProviderVariable: fitted(0.75, 1),
  TextSetting: fitted(0.75, 1),
  UsageSourceForm: fitted(1),
  TextGeneratorModels: sheet(0.75),
  TextGeneratorForm: fitted(1),
  AddProvider: fitted(1),
  Legal: modal,
};

const PUSHED: Options = {};

/** A stack's `screenOptions`: how `route` appears. */
export function routePresentation({ route }: { readonly route: { readonly name: string } }) {
  return presentations[route.name as keyof typeof presentations] ?? PUSHED;
}

export const isPresentedRoute = (name: string) =>
  (routePresentation({ route: { name } }).presentation ?? "card") !== "card";
