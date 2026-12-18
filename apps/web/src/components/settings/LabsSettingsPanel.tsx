import { msg } from "gt-react";
import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { FlaskConicalIcon } from "lucide-react";
import { useState } from "react";
import {
  AgentFeedbackMode,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import {
  persistClientSettingsUpdate,
  useClientSettings,
  useClientSettingsHydrationStatus,
} from "~/hooks/useSettings";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { BotsSection } from "./BotsSettings";
import { BotsProactiveGateRows } from "./BotsProactiveGateSettings";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { toastManager } from "../ui/toast";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { SecretInput } from "./SecretInput";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { threadPopoutsSupported } from "~/threadPopoutStore";

/** Features still settling in. */
/** Messaging serves one relay server; bots on any other server stay managed here. */
function useCommsManagesBots() {
  const { environment } = useSettingsScope();
  const commsEnvironmentId = useTeamRelayChatEnvironmentId();
  return commsEnvironmentId !== null && environment?.environmentId === commsEnvironmentId;
}

export function LabsSettingsPanel() {
  const hydrationStatus = useClientSettingsHydrationStatus();
  const accepted = useClientSettings((settings) => settings.labsWarningAccepted);
  // The settings behind the warning consume a link's #setting target, so the latest one is
  // kept and replayed on accept.
  const hash = useLocation({ select: (location) => location.hash });
  const [targetHash, setTargetHash] = useState(hash);
  if (hash !== "" && hash !== targetHash) setTargetHash(hash);
  if (hydrationStatus === "pending") return null;
  if (accepted) return <LabsSettings />;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div inert aria-hidden className="flex min-h-0 flex-1 flex-col opacity-40 blur-xs">
        <LabsSettings />
      </div>
      <LabsWarning targetHash={targetHash} />
    </div>
  );
}

/** Shown once per device so nobody turns on a Labs feature without knowing it is unfinished. */
function LabsWarning({ targetHash }: { readonly targetHash: string }) {
  const navigate = useNavigate();
  const gt = useGT();
  const accept = async () => {
    try {
      await persistClientSettingsUpdate((current) => ({ ...current, labsWarningAccepted: true }));
    } catch {
      toastManager.add({ type: "error", title: gt`Couldn't save. Try again.` });
      return;
    }
    if (targetHash !== "") void navigate({ to: ".", hash: targetHash, replace: true });
  };
  return (
    <div className="absolute inset-0 flex items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background/40 px-4 py-10">
      <section
        role="dialog"
        aria-labelledby="labs-warning-title"
        aria-describedby="labs-warning-description"
        className="dialog-glass w-full max-w-md rounded-2xl border p-6"
      >
        <FlaskConicalIcon className="size-6 text-muted-foreground" aria-hidden />
        <h2 id="labs-warning-title" className="mt-4 text-lg leading-tight font-semibold">
          <T>Labs features are not stable</T>
        </h2>
        <div id="labs-warning-description" className="mt-2 space-y-2 text-sm text-muted-foreground">
          <p>
            <T>
              Everything in Labs is still being built. Features here can change, break, or go away
              in any update, and some act on your threads and machines.
            </T>
          </p>
          <p>
            <T>Turn on only what you want to try. You can turn any of them off here later.</T>
          </p>
        </div>
        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" onClick={() => void navigate({ to: "/settings/general" })}>
            <T>Go back</T>
          </Button>
          <Button autoFocus onClick={() => void accept()}>
            <T>I understand</T>
          </Button>
        </div>
      </section>
    </div>
  );
}

function LabsSettings() {
  const gt = useGT();
  const settings = useScopedSettings();
  const commsManagesBots = useCommsManagesBots();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt`Beta`}>
        <BoringSidebarRow />
        <ThreadGroupsRow />
        <ThreadGroupTintRow />
        <BroadcastModeRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <WorkflowsRow />
        <WorkflowSkippedRunsRow />
        <BotsRow />
        <BotsProactiveGateRows />
        <BackgroundCompactionRow />
        <McpGatewayRow />
        <SimlockHostsRow />
        <FastWorktreeCheckoutRow />
        <DesktopControlRow />
        <AgentFeedbackRow />
      </SettingsSection>
      {settings.botsEnabled && !commsManagesBots ? <BotsSection /> : null}
    </SettingsPageContainer>
  );
}

function BoringSidebarRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar")}
      devicePreference
      description={gt`Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
      control={
        <Switch
          checked={settings.boringSidebarEnabled}
          onCheckedChange={(checked) => updateSettings({ boringSidebarEnabled: Boolean(checked) })}
          aria-label={gt`Boring sidebar (group by project)`}
        />
      }
    >
      {settings.boringSidebarEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <BoringSidebarMultilineRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function ThreadGroupsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("thread-groups")}
      settingKeys={["threadGroupsEnabled"]}
      description={gt`In the sidebar, choose Add to group… or Move to group… (under Organize if shown). Forks and agent-started threads join automatically. Subagents stay separate.`}
      control={
        <ScopedSwitch
          settingKeys={["threadGroupsEnabled"]}
          checked={settings.threadGroupsEnabled}
          onCheckedChange={(checked) => updateSettings({ threadGroupsEnabled: Boolean(checked) })}
          aria-label={gt`Thread groups`}
        />
      }
    />
  );
}

function ThreadGroupTintRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-group-tint")}
      devicePreference
      description={gt`Tint a thread group and its threads with the group's icon color.`}
      control={
        <Switch
          checked={settings.sidebarThreadGroupTint}
          onCheckedChange={(checked) =>
            updateSettings({ sidebarThreadGroupTint: Boolean(checked) })
          }
          aria-label={gt`Group color background`}
        />
      }
    />
  );
}

function BoringSidebarMultilineRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-multiline")}
      devicePreference
      className="px-0 py-2 sm:px-0"
      description={gt`Show folder threads on two lines: the title, then the items you place on the sidebar thread card in Appearance.`}
      control={
        <Switch
          checked={settings.boringSidebarMultilineRows}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarMultilineRows: Boolean(checked) })
          }
          aria-label={gt`Two-line folder rows`}
        />
      }
    />
  );
}

function BroadcastModeRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("broadcast-mode")}
      devicePreference
      description={gt`Hide detected emails, IP addresses and API keys on screen. Some details may still be visible. Sent and copied text stays unchanged.`}
      control={
        <Switch
          checked={settings.broadcastMode}
          onCheckedChange={(broadcastMode) => updateSettings({ broadcastMode })}
          aria-label={searchableSetting("broadcast-mode").title}
        />
      }
    />
  );
}

function ThreadPopoutWindowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("thread-popout-windows")}
      devicePreference
      description={gt`Open a thread in its own window, from its title or right-click menu.`}
      control={
        <Switch
          checked={settings.threadPopoutWindowsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ threadPopoutWindowsEnabled: Boolean(checked) })
          }
          aria-label={gt`Thread pop-out windows`}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt`Share a thread with a guest who watches it live in a browser and sends messages you approve. Sign in to T3 Connect to use guest links.`}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={
        <T>
          Share a thread with a guest who watches it live in a browser and sends messages you
          approve. Needs T3 Connect: sign in and link this machine in{" "}
          <Link to="/settings/access" className="underline underline-offset-2">
            Sharing & access
          </Link>
          . Turning it off stops every guest link.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt`Guest links`}
        />
      }
    />
  );
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt`Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.`}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt`Workflows`}
        />
      }
    />
  );
}

function BotsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const commsManagesBots = useCommsManagesBots();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bots-beta")}
      settingKeys={["botsEnabled"]}
      description={
        settings.botsEnabled && commsManagesBots ? (
          <T>
            Named bots that answer messages as threads on this server. Open{" "}
            <Link to="/bots">Bots</Link> or manage team approvals in{" "}
            <Link to="/bots/org">Bots → Org team bots</Link>.
          </T>
        ) : settings.botsEnabled ? (
          <T>
            Named bots that answer messages as threads on this server. Open the{" "}
            <Link to="/bots">Bots</Link> workspace from the sidebar switcher.
          </T>
        ) : (
          gt`Named bots that answer messages as threads on this server. Turning bots off stops all calls and wakes but keeps your bots.`
        )
      }
      control={
        <ScopedSwitch
          settingKeys={["botsEnabled"]}
          checked={settings.botsEnabled}
          onCheckedChange={(checked) => updateSettings({ botsEnabled: Boolean(checked) })}
          aria-label={gt`Bots`}
        />
      }
    />
  );
}

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

function WorkflowSkippedRunsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["workflowSkippedRunsKept"]);
  const gt = useGT();
  if (!settings.workflowsEnabled) return null;
  const kept = settings.workflowSkippedRunsKept;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflow-skipped-runs")}
      settingKeys={["workflowSkippedRunsKept"]}
      description={gt`How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.`}
      resetAction={
        mixed || kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT ? (
          <SettingResetButton
            ariaLabel={gt`Reset skipped runs kept to default`}
            onClick={() =>
              updateSettings({ workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : kept}
            min={0}
            max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
              updateSettings({ workflowSkippedRunsKept: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Skipped runs kept`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}

function BackgroundCompactionRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("background-compaction-beta")}
      settingKeys={["backgroundCompactionEnabled"]}
      description={m(backgroundCompactionDescription)}
      control={
        <ScopedSwitch
          settingKeys={["backgroundCompactionEnabled"]}
          checked={settings.backgroundCompactionEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ backgroundCompactionEnabled: Boolean(checked) })
          }
          aria-label={gt`Background compaction`}
        />
      }
    />
  );
}

function McpGatewayRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("mcp-gateway-beta")}
      settingKeys={["mcpGatewayEnabled"]}
      description={gt`Agents reach HTTP MCP servers through T3 Code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.`}
      control={
        <ScopedSwitch
          settingKeys={["mcpGatewayEnabled"]}
          checked={settings.mcpGatewayEnabled}
          onCheckedChange={(checked) => updateSettings({ mcpGatewayEnabled: Boolean(checked) })}
          aria-label={gt`MCP gateway`}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. T3 Code never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt`Simlock device hosts`}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt`On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt`Fast worktree checkout`}
        />
      }
    />
  );
}

/** Only servers started with the `desktop_control` feature flag offer it. */
function DesktopControlRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.featureFlags?.desktopControl !== true,
    )
  )
    return null;
  const keySaved =
    typeof settings.desktopControlClickFinderKey !== "string" ||
    settings.desktopControlClickFinderKey !== "";
  return (
    <>
      <SettingsRow
        serverScoped
        {...searchableSetting("desktop-control")}
        settingKeys={["enableDesktopControl"]}
        description={gt`Your agents can see this Mac's screen, use it with their own cursor, and draw on it to show you things, without asking first. Screenshots go to the thread's model provider. To stop an agent, press Escape twice, the Stop button at the top of its window, or Control-Option-Escape.`}
        control={
          <ScopedSwitch
            settingKeys={["enableDesktopControl"]}
            checked={settings.enableDesktopControl}
            onCheckedChange={(checked) =>
              updateSettings({ enableDesktopControl: Boolean(checked) })
            }
            aria-label={gt`Tandem`}
          />
        }
      />
      {settings.enableDesktopControl ? (
        <>
          <SettingsRow
            serverScoped
            title={gt`Click finder URL`}
            settingKeys={["desktopControlClickFinderUrl"]}
            description={gt`A Holo-3.1 server that finds things on screen from a description, so agents can click "the Send button" instead of guessing pixels. Leave empty to turn this off.`}
            control={
              <DraftInput
                size="sm"
                className="w-full @min-[32rem]/settings-row:w-56"
                value={settings.desktopControlClickFinderUrl}
                placeholder="http://host:8091"
                spellCheck={false}
                aria-label={gt`Click finder URL`}
                onCommit={(next) => updateSettings({ desktopControlClickFinderUrl: next.trim() })}
              />
            }
          />
          <SettingsRow
            serverScoped
            title={gt`Click finder key`}
            settingKeys={["desktopControlClickFinderKey"]}
            description={gt`Sent as a bearer token to the click finder above. Kept in this server's secret store.`}
            control={
              <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56">
                <SecretInput
                  size="sm"
                  className="min-w-0 flex-1"
                  configured={keySaved}
                  value=""
                  aria-label={gt`Click finder key`}
                  onCommit={(desktopControlClickFinderKey) =>
                    updateSettings({ desktopControlClickFinderKey })
                  }
                />
                {keySaved ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost-destructive"
                    onClick={() => updateSettings({ desktopControlClickFinderKey: "" })}
                    aria-label={gt`Clear click finder key`}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
            }
          />
        </>
      ) : null}
    </>
  );
}

/** Shows only when every machine in scope honors it; older servers drop the setting. */
const AGENT_FEEDBACK_MODES = AgentFeedbackMode.literals;
const AGENT_FEEDBACK_MODE_LABELS: Record<AgentFeedbackMode, string> = {
  off: msg("Off"),
  "on-request": msg("When I ask"),
  auto: msg("Automatic"),
};
const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

function AgentFeedbackRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const m = useMessages();
  const mixed = useScopedSettingsMixed(["agentFeedback"]);
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.agentFeedback !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-feedback")}
      settingKeys={["agentFeedback"]}
      description={
        mixed
          ? gt`The selected machines use different agent feedback modes.`
          : m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode])
      }
      control={
        <Select
          value={mixed ? null : settings.agentFeedback.mode}
          onValueChange={(mode) => {
            if (mode !== null) updateSettings({ agentFeedback: { mode } });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Agent feedback`}>
            <SelectValue>
              {(mode: AgentFeedbackMode | null) =>
                mode === null ? gt`Mixed` : m(AGENT_FEEDBACK_MODE_LABELS[mode])
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {AGENT_FEEDBACK_MODES.map((mode) => (
              <SelectItem key={mode} hideIndicator value={mode}>
                {m(AGENT_FEEDBACK_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
