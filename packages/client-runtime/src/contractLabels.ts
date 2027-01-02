/**
 * Translatable copies of the English labels in `@t3tools/contracts` helpers. Same ids, same
 * English; apps call these instead of the contracts helpers so the text follows the UI language.
 */
import type { BrowserImportFailureReason } from "@t3tools/contracts/browserImport";
import {
  managedCapabilityDenial as contractsManagedCapabilityDenial,
  managedUpdatesDenial as contractsManagedUpdatesDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import {
  CHECKPOINT_TOO_LARGE_NOTICE,
  RUN_STOPPED_BY_PROVIDER_REASON,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectCloneSnapshot, ProjectCloneStage } from "@t3tools/contracts/projectClone";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderRuntimeModeLimit } from "@t3tools/contracts/server";
import type { TailscaleServeProblem } from "@t3tools/contracts/tailscaleServe";
import {
  type WorktreeSetupStageId,
  worktreeSetupStageLabel as contractsWorktreeSetupStageLabel,
} from "@t3tools/contracts/worktreeSetup";
import type { IdleCompactionMode } from "@t3tools/contracts/settings";
import { mSource, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

// Contracts decides each stage's English label; this table only makes that text translatable.
const WORKTREE_SETUP_STAGE_LABELS: Readonly<Record<string, string>> = {
  "Check project and base branch": msg("Check project and base branch"),
  "Fetch base branch": msg("Fetch base branch"),
  "Check out files": msg("Check out files"),
  "Init submodules": msg("Init submodules"),
  "Run setup script": msg("Run setup script"),
  "Start agent": msg("Start agent"),
};

/** @public */
export function worktreeSetupStageLabel(id: WorktreeSetupStageId, resolve: M = mSource): string {
  const english = contractsWorktreeSetupStageLabel(id);
  return resolve(WORKTREE_SETUP_STAGE_LABELS[english] ?? english);
}

// Other stop reasons are an agent's own words and show as written.
const RUN_STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  [RUN_STOPPED_BY_USER_REASON]: msg("Stopped by user"),
  [RUN_STOPPED_BY_PROVIDER_REASON]: msg("Stopped by the provider"),
};

export function runStopReasonLabel(reason: string, resolve: M = mSource): string {
  const label = RUN_STOP_REASON_LABELS[reason];
  return label === undefined ? reason : resolve(label);
}

/** Notices that are neither known nor a stop reason show as written. */
export function systemNoticeLabel(message: string, resolve: M = mSource): string {
  return message === CHECKPOINT_TOO_LARGE_NOTICE
    ? resolve(
        msg(
          "Checkpoint skipped: over 256 MB of new data in a project folder. Its changes in this turn can't be shown as a diff, and a rewind may not restore it. To save checkpoints again, add large build or cache folders to .gitignore.",
        ),
      )
    : runStopReasonLabel(message, resolve);
}

const PROJECT_CLONE_STAGE_LABELS: Record<ProjectCloneStage, string | Msg> = {
  connecting: msg({ context: "git clone stage" })`Connecting`,
  counting: msg("Counting objects"),
  receiving: msg("Receiving objects"),
  resolving: msg("Resolving deltas"),
  checkout: msg("Checking out files"),
};

/** @public */
export function projectCloneStageLabel(stage: ProjectCloneStage, resolve: M = mSource): string {
  return resolve(PROJECT_CLONE_STAGE_LABELS[stage]);
}

/** @public */
export function projectCloneProgressSummary(
  snapshot: Pick<ProjectCloneSnapshot, "stage" | "percent" | "detail" | "stalled">,
  resolve: M = mSource,
): string {
  const parts = [projectCloneStageLabel(snapshot.stage, resolve)];
  if (snapshot.percent !== null) parts.push(`${snapshot.percent}%`);
  // The detail carries git's last transfer speed, which a stall makes a lie.
  if (snapshot.stalled) parts.push(resolve(msg({ context: "git clone progress" })`Stalled`));
  else if (snapshot.detail) parts.push(snapshot.detail);
  return parts.join(" · ");
}

/** @public */
export function managedUpdatesMessage(organization: string, resolve: M = mSource): string {
  return resolve(msg`${{ organization }} manages T3 Code updates.`);
}

/** @public */
export function managedNightlyDeniedMessage(organization: string, resolve: M = mSource): string {
  return resolve(
    msg`${{ organization }} manages T3 Code updates. Only stable releases can be installed.`,
  );
}

/** @public */
export function managedUpdatesDenial(
  summary: ManagedPolicySummary | undefined,
  resolve: M = mSource,
): string | undefined {
  return summary !== undefined && contractsManagedUpdatesDenial(summary) !== undefined
    ? managedUpdatesMessage(summary.organization, resolve)
    : undefined;
}

/** @public */
export function managedRuntimeModeCeilingMessage(
  organization: string,
  ceiling: RuntimeMode,
  resolve: M = mSource,
): string {
  switch (ceiling) {
    case "approval-required":
      return resolve(msg`${{ organization }} limits threads to Supervised.`);
    case "auto-accept-edits":
      return resolve(msg`${{ organization }} limits threads to Auto-accept edits.`);
    case "auto":
      return resolve(msg`${{ organization }} limits threads to Auto.`);
    case "full-access":
      return resolve(msg`${{ organization }} limits threads to Full access.`);
  }
}

/** @public */
export function managedRuntimeModeDenial(
  summary: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  resolve: M = mSource,
): string | undefined {
  const ceiling = summary?.limits?.maxRuntimeMode;
  return summary !== undefined && ceiling !== undefined && isRuntimeModeAbove(mode, ceiling)
    ? managedRuntimeModeCeilingMessage(summary.organization, ceiling, resolve)
    : undefined;
}

/** Why a provider cannot run `mode` in the current folder, or undefined when it can. */
export function providerRuntimeModeLimitMessage(
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  mode: RuntimeMode,
  resolve: M = mSource,
): string | undefined {
  const limit = limits?.find((candidate) => candidate.mode === mode);
  if (limit === undefined) return undefined;
  // Only Claude's auto mode reports limits today.
  switch (limit.reason) {
    case "managed-settings":
      return resolve(msg("Your organization's Claude settings turn auto mode off."));
    case "user-settings":
      return resolve(msg("Your Claude settings turn auto mode off."));
    case "project-settings":
      return resolve(msg("This project's Claude settings turn auto mode off."));
    case "settings":
      return resolve(msg("Claude's settings turn auto mode off."));
  }
}

export type ManagedCapability =
  | "remoteClients"
  | "connect"
  | "webhookTasks"
  | "browserCookieImport"
  | "previewTunnel"
  | "worktreeLayoutCommands";

function managedCapabilityDeniedMessage(
  organization: string,
  capability: ManagedCapability,
  resolve: M,
): string {
  switch (capability) {
    case "remoteClients":
      return resolve(
        msg`${{ organization }}'s policy does not allow connecting from other devices.`,
      );
    case "connect":
      return resolve(msg`${{ organization }}'s policy does not allow T3 Connect.`);
    case "webhookTasks":
      return resolve(msg`${{ organization }}'s policy does not allow webhook tasks.`);
    case "browserCookieImport":
      return resolve(msg`${{ organization }}'s policy does not allow importing browser cookies.`);
    case "previewTunnel":
      return resolve(
        msg`${{ organization }}'s policy does not allow opening this machine's local servers on other devices.`,
      );
    case "worktreeLayoutCommands":
      return resolve(
        msg`${{ organization }}'s policy does not allow project worktree layout commands.`,
      );
  }
}

/** @public */
export function managedCapabilityDenial(
  summary: ManagedPolicySummary | undefined,
  capability: ManagedCapability,
  resolve: M = mSource,
): string | undefined {
  return summary !== undefined &&
    contractsManagedCapabilityDenial(summary, capability) !== undefined
    ? managedCapabilityDeniedMessage(summary.organization, capability, resolve)
    : undefined;
}

export const backgroundCompactionDescription = msg`Compact threads in the background to avoid pauses (${{ providers: "Codex, Claude, Pi, OpenCode" }}).`;

const IDLE_COMPACTION_MODE_LABELS: Record<IdleCompactionMode | "default", string | Msg> = {
  default: msg("Use default"),
  onReturn: msg("When you return"),
  beforeCacheExpires: msg("Before the cache expires (beta)"),
  off: msg({ context: "idle compaction mode" })`Never`,
};

/** @public Labels for `IDLE_COMPACTION_MODES` values, plus the per-instance "default". */
export function idleCompactionModeLabel(
  mode: IdleCompactionMode | "default",
  resolve: M = mSource,
): string {
  return resolve(IDLE_COMPACTION_MODE_LABELS[mode]);
}

const BROWSER_IMPORT_FAILURE_MESSAGES: Record<BrowserImportFailureReason, string> = {
  notInstalled: msg("Not installed on this machine."),
  needsKeychainApproval: msg("Needs Keychain access to read its cookies."),
  keychainItemMissing: msg(
    "No encryption key in your Keychain. Sign in to that browser once, then retry.",
  ),
  needsFullDiskAccess: msg(
    "Give T3 Code Full Disk Access in System Settings → Privacy & Security, then retry.",
  ),
  browserRunning: msg("Quit the browser first so its cookie database can be read."),
  unsupportedPlatform: msg("Importing from this browser isn't possible on this platform."),
  keychainUnavailable: msg(
    "The system keyring could not be accessed. Make sure your desktop keyring is running and unlocked, then retry.",
  ),
  unknownSource: msg("That browser is no longer available to import from."),
  unknownSourceProfile: msg("That browser profile no longer exists."),
  sessionUnavailable: msg("The target profile could not be opened."),
  profileNotSaved: msg(
    "The cookies were imported, but the new profile couldn't be saved. Try again.",
  ),
  profileLimitReached: msg(
    "You've reached the profile limit. Delete a profile or import into an existing one.",
  ),
  readFailed: msg("The browser's cookie database could not be read."),
};

/** @public `BROWSER_IMPORT_FAILURE_COPY[reason]`, translated. */
export function browserImportFailureMessage(
  reason: BrowserImportFailureReason,
  resolve: M = mSource,
): string {
  return resolve(BROWSER_IMPORT_FAILURE_MESSAGES[reason]);
}

const TAILSCALE_SERVE_PROBLEM_MESSAGES: Readonly<
  Record<Exclude<TailscaleServeProblem, "unknown">, string | Msg>
> = {
  "not-running": msg("T3 Code can't reach Tailscale. Check that it's installed and running."),
  "signed-out": msg("Sign in to Tailscale first."),
  "https-disabled": msg`HTTPS certificates are off for your tailnet. Turn them on at ${{ url: "https://login.tailscale.com/admin/dns" }}.`,
  "operator-required": msg`Tailscale needs you to be its operator. Run ${{ command: "`sudo tailscale set --operator=$USER`" }} once.`,
  "port-in-use": msg(
    "Another server or app already uses this port on your tailnet. Choose a different port.",
  ),
};

/** `TAILSCALE_SERVE_PROBLEM_COPY[problem]`, translated; null when there is nothing to tell. */
export function tailscaleServeProblemMessage(
  problem: TailscaleServeProblem | undefined,
  resolve: M = mSource,
): string | null {
  return problem === undefined || problem === "unknown"
    ? null
    : resolve(TAILSCALE_SERVE_PROBLEM_MESSAGES[problem]);
}

// The server's source-control discovery hints, in the same English; commands and URLs stay as is.
const INSTALL_HINTS = [
  msg`Install Git from ${{ url: "https://git-scm.com/downloads" }} or with your package manager.`,
  msg`Install Jujutsu with ${{ command: "`brew install jj`" }} or from ${{ url: "https://github.com/jj-vcs/jj" }}.`,
  msg`Install the GitHub command-line tool (${{ cli: "`gh`" }}) via ${{ url: "https://cli.github.com/" }} or your package manager (for example ${{ command: "`brew install gh`" }}).`,
  msg`Install the GitLab command-line tool (${{ cli: "`glab`" }}) from ${{ url: "https://gitlab.com/gitlab-org/cli" }} or your package manager (for example ${{ command: "`brew install glab`" }}).`,
  msg`Install the Azure command-line tools (${{ cli: "`az`" }}), then enable Azure DevOps support with ${{ command: "`az extension add --name azure-devops`" }}.`,
  msg("Add a Bitbucket token in Settings → Source control & issues."),
  msg(
    "Add your Bitbucket server URL and an HTTP access token in Settings → Source control & issues.",
  ),
  msg`Install the Origin CLI with ${{ install: "`curl -fsSL https://downloads.cursor.com/origin/install.sh | sh`" }}, then run ${{ login: "`origin auth login`" }}.`,
  msg`Install ${{ fj: "`fj`" }} 0.6 or later from ${{ fjUrl: "https://codeberg.org/forgejo-contrib/forgejo-cli" }} and run ${{ fjLogin: "`fj --host <server-url> auth add-token`" }}, or install ${{ gt: "`gt`" }} 2.0 or later from ${{ gtUrl: "https://gitea.com/gitea/cli" }} and run ${{ gtLogin: "`gt auth login --host <server-url>`" }} for each Forgejo or Gitea server.`,
  msg`Install the GitCafe CLI with ${{ install: "`bun install -g @gitcafe/cli`" }}, then run ${{ login: "`cafe auth login --host https://git.cafe/api`" }}, save a token in Settings, or set ${{ variable: "CAFE_TOKEN" }} on the server.`,
  msg`Install the TanStack Source CLI with ${{ install: "`curl -fsSL https://source.tanstack.com/install | sh`" }}, then run ${{ login: "`src auth login --web --hostname source.tanstack.com`" }}, save a token in Settings, or set ${{ variable: "SRC_TOKEN" }} on the server.`,
];

/** @public A source-control `installHint`, translated when it is one of the server's fixed hints. */
export function sourceControlInstallHintText(hint: string, resolve: M = mSource): string {
  const known = INSTALL_HINTS.find((entry) => mSource(entry) === hint);
  return known === undefined ? hint : resolve(known);
}

/** Asked before servers start deleting old tool calls, which the short row can't fully describe. */
export function deleteOldToolCallsConfirmation(environments: ReadonlyArray<string>, resolve: M) {
  return {
    title: resolve(msg("Delete old tool calls?")),
    message: resolve(
      msg`Tool calls and reasoning are permanently deleted on ${{ environments: environments.join(", ") }}: after 2 days for subagents and compacted context, 30 days for other threads.`,
    ),
    confirmText: resolve(msg("Turn on")),
  };
}
