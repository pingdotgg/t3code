import type { ProjectSettingsOverrides, ServerSettings } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import type { SettingsPath } from "./settingsSearch";

type OverrideKey = keyof ProjectSettingsOverrides;

/** Where a project can differ from the shared settings, and what each difference is called. */
const OVERRIDE_PAGES: ReadonlyArray<{
  readonly to: SettingsPath;
  /** Offered on every project's page, not only once something there differs. */
  readonly common?: true;
  readonly labels: { readonly [K in OverrideKey]?: string | Msg };
}> = [
  {
    to: "/settings/threads",
    common: true,
    labels: {
      defaultModelSelection: msg("Model"),
      defaultThreadEnvMode: msg("Workspace"),
      defaultRuntimeMode: msg("Permissions"),
      textGenerationModelSelection: msg("Text generation model"),
      sourceControlWriterModelSelection: msg("Writer model"),
      threadTitleInstructions: msg("Thread titles"),
      sidebarAutoSettleOnMerge: msg("Settling"),
      sidebarAutoSettleAfterDays: msg("Settling"),
      sidebarAutoSettleKeepPullRequests: msg("Settling"),
      responseStreamingMode: msg("Response streaming"),
      continueThreadsAfterServerUpdate: msg("Continue after restarts"),
    },
  },
  {
    to: "/settings/worktrees",
    common: true,
    labels: {
      newWorktreesStartFromOrigin: msg("Start from remote"),
      worktreeSubmodules: msg("Submodules"),
      branchNamingMode: msg("Branch names"),
      branchNamePrefix: msg("Branch names"),
      branchNameInstructions: msg("Branch names"),
      worktreeCleanup: msg("Cleanup"),
    },
  },
  {
    to: "/settings/source-control",
    common: true,
    labels: {
      sourceControlWritingStyle: msg("Commit and pull request text"),
      defaultAutoPull: msg("Automatically pull"),
      pullRequestMergeMethod: msg("Merge method"),
      removeAgentCreditsOnMerge: msg("Agent credits"),
    },
  },
  {
    to: "/settings/diffs",
    labels: {
      reviewGuideModelSelection: msg("Review guides"),
      reviewGuideInstructions: msg("Review guides"),
    },
  },
  {
    to: "/settings/providers",
    common: true,
    labels: { providerInstances: msg("Providers in use") },
  },
  {
    to: "/settings/tools",
    common: true,
    labels: { mcpServers: msg("MCP servers"), disabledSkills: msg("Skills") },
  },
  { to: "/settings/browser", labels: { enableAgentBrowserAccess: msg("Browser access") } },
  { to: "/settings/devices", labels: { enableAgentDeviceAccess: msg("Device access") } },
  { to: "/settings/voice", labels: { speechProjectCustomWords: msg("Custom words") } },
  { to: "/settings/projects", labels: { defaultProjectScripts: msg("Actions") } },
];

/** What `members` change, by the page that holds it. */
export function projectOverridesByPage(
  members: ReadonlyArray<Pick<SidebarProjectGroupMember, "environmentId" | "id">>,
  settingsOf: (
    environmentId: SidebarProjectGroupMember["environmentId"],
  ) => ServerSettings | undefined,
  resolve: (message: string | Msg) => string,
) {
  const entries = members.map(
    (member) => settingsOf(member.environmentId)?.projectSettingsOverrides[member.id] ?? {},
  );
  return OVERRIDE_PAGES.map(({ to, common = false, labels }) => ({
    to,
    common,
    changed: [
      ...new Set(
        (Object.keys(labels) as OverrideKey[]).flatMap((key) =>
          entries.some((entry) => Object.hasOwn(entry, key) && entry[key] !== undefined)
            ? [resolve(labels[key]!)]
            : [],
        ),
      ),
    ],
  }));
}
