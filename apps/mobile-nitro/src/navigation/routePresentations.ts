import type { SettingsRoutes, TabStackRoutes } from "../routes.ts";
import type { SheetStackNavigationOptions } from "./createSheetStackNavigator.tsx";

type Options = Pick<SheetStackNavigationOptions, "presentation" | "sheetDetents">;

/** apps/mobile's sheetRoute on iOS: opens at `detent` and expands to full height. */
const sheet = (detent: number): Options => ({
  presentation: "formSheet",
  sheetDetents: [detent, 1],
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
  IssueEdit: sheet(0.75),
  IssueLabels: sheet(0.75),
  IssueAssignees: sheet(0.75),
  IssueFilterSearch: sheet(0.75),
  ThreadReviewComment: sheet(0.55),
  // apps/mobile draws this as a sheet over its terminal.
  ThreadTerminalOutput: sheet(0.75),
  ThreadAgents: sheet(0.5),
  WorkflowStep: sheet(0.6),
  ThreadBackgroundWork: sheet(0.82),
  ThreadGuestShare: sheet(0.5),
  ThreadHandoff: sheet(0.6),
  ThreadWorkspace: sheet(0.62),
  NativeChildWork: sheet(0.65),
  ThreadGroupEdit: sheet(0.75),
  ThreadArrangement: modal,
  LinkedThread: sheet(0.9),
  GitOverview: sheet(0.55),
  ThreadPullRequests: sheet(0.55),
  GitCommit: sheet(0.8),
  GitBranches: sheet(0.55),
  // apps/mobile caps this sheet at 0.7 instead of full height.
  GitConfirm: { presentation: "formSheet", sheetDetents: [0.55, 0.7] },
  ConnectOnboarding: sheet(0.6),
  McpApp: modal,
  // apps/mobile's immersive full-width routes: the browser and device viewers draw their own bar.
  ThreadBrowserPreview: modal,
  ThreadDevicePreview: modal,
  ThreadLocalPreview: modal,
  // apps/mobile previews images in QuickLook, a full-screen modal.
  ImagePreview: modal,
  VoiceModels: sheet(0.75),
  CloudVoice: sheet(0.75),
  // A long form, so it opens at full height.
  McpServer: { presentation: "formSheet", sheetDetents: [1] },
  CustomModel: { presentation: "formSheet", sheetDetents: [1] },
  WritingInstructions: { presentation: "formSheet", sheetDetents: [1] },
  SourceControlCredential: { presentation: "formSheet", sheetDetents: [1] },
  SecretProvider: { presentation: "formSheet", sheetDetents: [1] },
  ThemeEditor: { presentation: "formSheet", sheetDetents: [1] },
  ProviderSecret: sheet(0.75),
  ProviderVariable: sheet(0.75),
  AddUsageSource: { presentation: "formSheet", sheetDetents: [1] },
  TextSetting: sheet(0.75),
  TextGeneratorModels: sheet(0.75),
  TextGeneratorForm: { presentation: "formSheet", sheetDetents: [1] },
  AddProvider: { presentation: "formSheet", sheetDetents: [1] },
  Legal: modal,
};

const PUSHED: Options = {};

/** A stack's `screenOptions`: how `route` appears. */
export function routePresentation({ route }: { readonly route: { readonly name: string } }) {
  return presentations[route.name as keyof typeof presentations] ?? PUSHED;
}

export const isPresentedRoute = (name: string) =>
  (routePresentation({ route: { name } }).presentation ?? "card") !== "card";
