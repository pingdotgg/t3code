/**
 * Upstream features a product build can hide.
 *
 * Hiding instead of deleting keeps upstream syncs cheap: the upstream code
 * stays, and a few hook points read these flags. Core defaults keep upstream
 * behaviour (`UPSTREAM_PRODUCT_FLAGS`); the Cue product, meaning the
 * public build and pro, passes `CUE_PRODUCT_FLAGS` to its server and
 * web compositions. The hook points are listed in
 * `docs/internals/product-flags.md`.
 */
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";

export interface ProductFlags {
  /** Pull requests for users: the PR page, panels, badges, settings and shortcuts, review guides. */
  readonly pullRequests: boolean;
  /**
   * Pull requests for agents: the link and watch tools, the jobs that link, sync and watch PRs and
   * wake the thread, and the runtime instructions that tell agents to use them.
   */
  readonly pullRequestAgentTools: boolean;
  /**
   * The terminal as a right-panel surface: its launcher entry, its tab, the
   * shortcuts used while a terminal has focus, and the terminal font setting.
   */
  readonly terminalSurface: boolean;
  /**
   * The rest of the integrated terminal: the bottom drawer and its toggle,
   * project scripts, "Run in terminal", and the worktree setup terminal.
   */
  readonly terminal: boolean;
  /** The settled-thread lifecycle: settle, auto-settle, the Settled section. Snooze stays. */
  readonly threadSettlement: boolean;
  /** Devices and simulators: the device panel, its settings, the device agent tools. */
  readonly devices: boolean;
  /** Outside agents signing in to `/mcp` with OAuth, and the `/connect-agent` approval page. */
  readonly mcpOAuth: boolean;
  /**
   * Scheduled tasks that run on a webhook: the "On webhook" trigger, the hook
   * route, and Cue Connect holding webhook requests while offline.
   */
  readonly scheduledTaskWebhooks: boolean;
  /** The macOS desktop app offering itself as the default web browser. */
  readonly defaultBrowser: boolean;
  /** Installing the CLI on the PATH from Settings: `cue` in Cue, `t3` upstream. */
  readonly cliCommand: boolean;
  /** MCP apps rendered and run inline in threads. */
  readonly mcpApps: boolean;
  /** The notes on usage data, in onboarding and in Settings, with the privacy policy link. */
  readonly usageDataNotice: boolean;
  /** Linking a T3 Chat account for more Connect tunnels: the account page and upgrade links. */
  readonly t3Chat: boolean;
  /** Triage an issue from the command palette; its playbook files reports upstream. */
  readonly triage: boolean;
  /**
   * Switching every connected machine along with this app's update track. It
   * looks up the target release of the `t3` package on npm.
   */
  readonly fleetTrackSwitch: boolean;
  /**
   * Offers of upstream's phone app (the Welcome page's phone section, Settings'
   * Mobile app row). It signs in to upstream's Connect, not this product's relay.
   */
  readonly mobileApp: boolean;
  /** Upstream's standalone `t3` installer (t3.codes/install.sh), offered where a computer needs the CLI. */
  readonly standaloneCli: boolean;
  /**
   * Upstream's Issues: the Issues page and its sidebar and command palette entries, issue panels,
   * linked issue rows, and issue links opening in the app. Off makes them opt-in: the user turns
   * them on in Settings, General, "Issues". The server and the agents' issue tools stay.
   */
  readonly issues: boolean;
  /** Prompt stash: the global Stash tab on composers, its drawer, and the Mod+S shortcut. */
  readonly promptStash: boolean;
}

export type ProductFlag = keyof ProductFlags;

export const UPSTREAM_PRODUCT_FLAGS: ProductFlags = Object.freeze({
  pullRequests: true,
  pullRequestAgentTools: true,
  terminalSurface: true,
  terminal: true,
  threadSettlement: true,
  devices: true,
  mcpOAuth: true,
  scheduledTaskWebhooks: true,
  defaultBrowser: true,
  cliCommand: true,
  mcpApps: true,
  usageDataNotice: true,
  t3Chat: true,
  triage: true,
  fleetTrackSwitch: true,
  mobileApp: true,
  standaloneCli: true,
  issues: true,
  promptStash: true,
});

export const CUE_PRODUCT_FLAGS: ProductFlags = Object.freeze({
  pullRequests: true,
  pullRequestAgentTools: true,
  terminalSurface: true,
  terminal: true,
  threadSettlement: true,
  devices: true,
  mcpOAuth: true,
  scheduledTaskWebhooks: true,
  defaultBrowser: true,
  cliCommand: true,
  mcpApps: true,
  usageDataNotice: true,
  t3Chat: false,
  triage: false,
  fleetTrackSwitch: false,
  mobileApp: true,
  standaloneCli: false,
  issues: true,
  promptStash: false,
});

/**
 * UI surfaces a product can replace with its own version. Each one is either
 * `upstream` (exactly upstream's UI) or `cue` (the product's version,
 * in the product's own files, behind a minimal hook in upstream's file). Web
 * reads them through `productSurface` in `apps/web/src/product/productFlags.ts`.
 */
export type ProductSurfaceVariant = "upstream" | "cue";

export interface ProductSurfaces {
  /** The sidebar's Projects section, in place of the header's project scope button. */
  readonly sidebarProjects: ProductSurfaceVariant;
  /**
   * Sidebar thread rows. With `cue` the user picks them in Settings,
   * Appearance, "Thread list": compact rows (the default) or upstream's.
   */
  readonly sidebarThreadRow: ProductSurfaceVariant;
  /**
   * The sidebar's titlebar row. With `cue` it shows no brand and no
   * stage badge, and the sidebar toggle lines up with the sidebar's row icons.
   */
  readonly sidebarHeader: ProductSurfaceVariant;
  /**
   * The composer. With `cue` it looks like V1's: its footer lays
   * upstream's own controls out as V1 did (attach, mode, provider and model,
   * effort and context, access, then the context ring and send) in V1's
   * text-only style, the card, send button and backdrop fade are V1's, and a
   * timeline scroll never collapses it.
   */
  readonly composerFooter: ProductSurfaceVariant;
  /**
   * The row under the composer. With `cue` it is V1's quiet row: the
   * chat's project icons and `+`, upstream's checkout mode and branch, and the
   * right-panel toggle, which then leaves the header.
   */
  readonly composerContextRow: ProductSurfaceVariant;
  /**
   * The sidebar on the macOS desktop app. With `cue` and the Cue
   * theme it is translucent over the window's native vibrancy, as in V1.
   */
  readonly sidebarVibrancy: ProductSurfaceVariant;
  /**
   * The sidebar footer's update control. With `cue` one bell holds app,
   * server and provider updates and the background notices.
   */
  readonly sidebarNotifications: ProductSurfaceVariant;
  /**
   * The desktop sidebar's layout. With `cue` it has no hide button: its
   * width decides between the full sidebar and a compact column of the same
   * rows as icons, and upstream's separate compact sidebar is not mounted.
   */
  readonly sidebarLayout: ProductSurfaceVariant;
  /**
   * The thread details card on the chat canvas. With `cue` it is closed
   * in every thread until the user opens it, and nothing opens it for them.
   */
  readonly threadDetailsCard: ProductSurfaceVariant;
  /**
   * First run on a local or paired server. With `cue` a new user lands
   * in the app at once while it sets up OpenCode, unless their own agent
   * already works; the Welcome page stays at /welcome for other agents.
   */
  readonly onboarding: ProductSurfaceVariant;
  /**
   * What a fresh Cue Connect sign-in opens. With `cue` the
   * desktop app shows no wizard: it publishes this environment and adds the
   * account's other computers. Web clients keep upstream's dialog.
   */
  readonly connectOnboarding: ProductSurfaceVariant;
}

export type ProductSurface = keyof ProductSurfaces;

export const UPSTREAM_PRODUCT_SURFACES: ProductSurfaces = Object.freeze({
  sidebarProjects: "upstream",
  sidebarThreadRow: "upstream",
  sidebarHeader: "upstream",
  composerFooter: "upstream",
  composerContextRow: "upstream",
  sidebarVibrancy: "upstream",
  sidebarNotifications: "upstream",
  sidebarLayout: "upstream",
  threadDetailsCard: "upstream",
  onboarding: "upstream",
  connectOnboarding: "upstream",
});

export const CUE_PRODUCT_SURFACES: ProductSurfaces = Object.freeze({
  sidebarProjects: "cue",
  sidebarThreadRow: "upstream",
  sidebarHeader: "cue",
  composerFooter: "cue",
  composerContextRow: "cue",
  sidebarVibrancy: "cue",
  sidebarNotifications: "cue",
  sidebarLayout: "cue",
  threadDetailsCard: "cue",
  onboarding: "cue",
  connectOnboarding: "cue",
});

type CapabilityKey = {
  [K in keyof ExecutionEnvironmentCapabilities]-?: NonNullable<
    ExecutionEnvironmentCapabilities[K]
  > extends boolean
    ? K
    : never;
}[keyof ExecutionEnvironmentCapabilities];

interface HiddenPieces {
  /** Environment capabilities the server stops advertising, so every client hides their UI. */
  readonly capabilities: ReadonlyArray<CapabilityKey>;
  /** Keybinding commands dropped from the resolved bindings, by prefix or exact name. */
  readonly keybindingCommands: ReadonlyArray<string>;
  /** Settings search items, by id. Keybinding items follow `keybindingCommands`. */
  readonly settingsSearchIds: ReadonlyArray<string>;
  /** Right-panel launcher entries, by label. */
  readonly rightPanelSurfaces: ReadonlyArray<string>;
}

const HIDDEN_PIECES: Readonly<Record<ProductFlag, HiddenPieces>> = {
  pullRequests: {
    capabilities: [
      "pullRequests",
      "pullRequestChecks",
      "threadPullRequests",
      "threadPullRequestWatch",
      "pullRequestStackActions",
      "threadPullRequestLinking",
    ],
    keybindingCommands: ["pullRequest."],
    settingsSearchIds: [
      "pull-request-merge-method",
      "remove-agent-credits-on-merge",
      "pull-request-routing",
      "auto-settle-merged-threads",
      "review-guides",
      "review-guide-model",
      "review-guide-instructions",
      "pull-request-links-open-in-app",
    ],
    rightPanelSurfaces: ["Pull request", "Linked items"],
  },
  pullRequestAgentTools: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  terminalSurface: {
    capabilities: [],
    keybindingCommands: ["terminal."],
    settingsSearchIds: ["terminal-font"],
    rightPanelSurfaces: ["Terminal"],
  },
  terminal: {
    capabilities: [],
    // The surface keeps the shortcuts that only work while a terminal has
    // focus. Project scripts run in the drawer, so their commands go with it.
    keybindingCommands: ["terminal.toggle", "script."],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  threadSettlement: {
    capabilities: [
      "threadSettlement",
      "threadAutoSettlement",
      "threadAutoSettleOptOut",
      "threadAutoSettlementScope",
      "settledWorktreeCleanup",
    ],
    keybindingCommands: ["thread.settle"],
    settingsSearchIds: [
      "auto-settle-inactive-threads",
      "auto-settle-merged-threads",
      "keep-threads-with-pull-requests",
      "days-before-auto-settle",
    ],
    rightPanelSurfaces: [],
  },
  devices: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [
      "device-sources",
      "agent-device-access",
      "device-hub",
      "device-platform-support",
    ],
    rightPanelSurfaces: ["Device"],
  },
  mcpOAuth: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  scheduledTaskWebhooks: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: ["hold-webhooks-while-offline"],
    rightPanelSurfaces: [],
  },
  defaultBrowser: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  cliCommand: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: ["cli-command"],
    rightPanelSurfaces: [],
  },
  mcpApps: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  usageDataNotice: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: ["privacy-policy"],
    rightPanelSurfaces: [],
  },
  t3Chat: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  triage: {
    capabilities: ["triage"],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  fleetTrackSwitch: {
    capabilities: ["npmReleaseLookup"],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  mobileApp: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: ["mobile-app"],
    rightPanelSurfaces: [],
  },
  standaloneCli: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  // A user setting can turn Issues back on, so nothing here hides for good.
  issues: {
    capabilities: [],
    keybindingCommands: [],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
  promptStash: {
    capabilities: [],
    keybindingCommands: ["composer.stash"],
    settingsSearchIds: [],
    rightPanelSurfaces: [],
  },
};

function hiddenPieces(flags: ProductFlags): ReadonlyArray<HiddenPieces> {
  return (Object.keys(HIDDEN_PIECES) as ProductFlag[])
    .filter((flag) => !flags[flag])
    .map((flag) => HIDDEN_PIECES[flag]);
}

/** Capability overrides for the environment descriptor; empty with upstream flags. */
export function hiddenProductCapabilities(
  flags: ProductFlags,
): Partial<Record<CapabilityKey, false>> {
  return Object.fromEntries(
    hiddenPieces(flags).flatMap((pieces) => pieces.capabilities.map((key) => [key, false])),
  );
}

function matchesCommand(patterns: ReadonlyArray<string>, command: string): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith(".") ? command.startsWith(pattern) : command === pattern,
  );
}

export function isProductKeybindingCommandShown(flags: ProductFlags, command: string): boolean {
  return !hiddenPieces(flags).some((pieces) => matchesCommand(pieces.keybindingCommands, command));
}

const KEYBINDING_SEARCH_ID_PREFIX = "keybinding-";

export function isProductSettingsSearchItemShown(flags: ProductFlags, id: string): boolean {
  if (id.startsWith(KEYBINDING_SEARCH_ID_PREFIX)) {
    return isProductKeybindingCommandShown(flags, id.slice(KEYBINDING_SEARCH_ID_PREFIX.length));
  }
  return !hiddenPieces(flags).some((pieces) => pieces.settingsSearchIds.includes(id));
}

export function isProductRightPanelSurfaceShown(flags: ProductFlags, label: string): boolean {
  return !hiddenPieces(flags).some((pieces) => pieces.rightPanelSurfaces.includes(label));
}
