import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";

/**
 * Starting policy for new organizations: locks `defaultTheme` to `"plana"` and restricts
 * `allowedDrivers` to `claudeAgent`; other entries are editable defaults or `ui` choices.
 */
export const STARTING_ORG_POLICY = {
  schemaVersion: 1,
  organization: "Plana",
  limits: {
    providers: {
      allowedDrivers: [ProviderDriverKind.make("claudeAgent")],
    },
  },
  settings: {
    defaultTheme: { value: "plana", locked: true },
    // Plana users do not update agents themselves; with checks off the sidebar offers no updates.
    enableProviderUpdateChecks: { value: false, locked: false },
  },
  clientSettings: {
    toolCallVisibility: { value: "zen", locked: false },
    language: { value: "sv", locked: false },
    // The web app bundles this face (apps/web/src/main.tsx).
    fontFamilySans: { value: "Instrument Sans Variable", locked: false },
    // One line per conversation: its title and status. Ids are client-runtime's thread-row-layout.
    sidebarRowLayout: {
      value: {
        top: ["title", "spacer", "time"],
        middle: [],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "environment",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "subagents",
        ],
      },
      locked: false,
    },
  },
  ui: {
    appName: "Plana",
    logoUrl: "https://planasolutions.ai/favicon.svg",
    monochromeLogo: true,
    hidden: [
      "git",
      "dev",
      "modelPicker",
      "accessControls",
      "workspaceDetails",
      "projectFilter",
      "settledShelf",
      "connect",
      "t3Chat",
      "mobileClients",
    ],
    settingsSections: [
      "/settings/general",
      "/settings/appearance",
      "/settings/chat",
      "/settings/voice",
      "/settings/projects",
      "/settings/keybindings",
      "/settings/providers",
      "/settings/tools",
      "/settings/threads",
      "/settings/browser",
      "/settings/scheduled-tasks",
      "/settings/secrets",
      "/settings/organization",
      "/settings/archived",
    ],
  },
} as const satisfies ManagedPolicyDocument;
