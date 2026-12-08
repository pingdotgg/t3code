import type { ManagedPolicyDocument } from "@t3tools/contracts";

/**
 * The policy each new organization starts with: Plana's look on upstream's managed policy.
 * `defaultTheme` is locked to the published `"plana"` environment theme so servers stay on it;
 * every other entry is a default (`locked: false`) or a plain `ui` choice admins can edit.
 * A Plana web build also shows it before anyone signs in (apps/web/src/plana/startingLook.ts).
 */
export const STARTING_ORG_POLICY = {
  schemaVersion: 1,
  organization: "Plana",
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
    shell: "plana",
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
    ],
  },
} as const satisfies ManagedPolicyDocument;
