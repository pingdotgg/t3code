import { useUiTranslation } from "~/hooks/useUiTranslation";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
} from "@t3tools/contracts";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { requestConfirmDialog } from "~/confirmDialog";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsNumberStepper } from "./SettingsNumberStepper";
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
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";
import { threadPopoutsSupported } from "~/threadPopoutStore";

/** Features still settling in. */
export function LabsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt`Labs`}>
        <ThreadGroupsRow />
        <ThreadGroupTintRow />
        <BroadcastModeRow />
        {threadPopoutsSupported ? <ThreadPopoutWindowsRow /> : null}
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <BotBetaRow />
        <WorkflowsRow />
        <WorkflowSkippedRunsRow />
        <McpGatewayRow />
        <SimlockHostsRow />
        <MeituanIntegrationBetaRow />
      </SettingsSection>
    </SettingsPageContainer>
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
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={t(
        "Share a thread with a guest who watches it live in their browser and sends messages you approve. Sign in to T3 Connect to use guest links.",
      )}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          {t("Sign in")}
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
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
        <>
          {t(
            "Share a thread with a guest who watches it live in a browser and sends messages you approve. Needs T3 Connect: sign in and link this machine in",
          )}{" "}
          <Link to="/settings/access" className="underline underline-offset-2">
            {t("Sharing & access")}
          </Link>
          {t(". Turning it off stops every guest link.")}
        </>
      }
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={t("Guest links")}
        />
      }
    />
  );
}

function BotBetaRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-beta")}
      settingKeys={["botEnabled"]}
      description={
        settings.botEnabled ? (
          <T>
            Coordinate projects, threads, and pull requests through a customizable persistent
            assistant.{" "}
            <Link to="/settings/bot" className="underline underline-offset-2">
              Configure name, icon, model, and supervision
            </Link>
            .
          </T>
        ) : (
          gt`Coordinate projects, threads, and pull requests through a customizable persistent assistant. Turning it off pauses event-driven fleet supervision.`
        )
      }
      control={
        <ScopedSwitch
          settingKeys={["botEnabled"]}
          checked={settings.botEnabled}
          onCheckedChange={(checked) => updateSettings({ botEnabled: Boolean(checked) })}
          aria-label={gt`Bot`}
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
        <SettingsNumberStepper
          value={mixed ? null : kept}
          min={0}
          max={MAX_WORKFLOW_SKIPPED_RUNS_KEPT}
          ariaLabel={gt`Skipped runs kept`}
          placeholder={mixed ? gt`Mixed` : undefined}
          onValueCommitted={(value) => {
            if (value === null || !Number.isInteger(value) || (!mixed && value === kept)) return;
            updateSettings({ workflowSkippedRunsKept: value });
          }}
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
      description={gt`T3 Code handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once T3 Code knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.`}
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
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <>
          {t("Let the Device panel lease simulators and emulators from your own")}{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          {t("pool, added in")}{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            {t("Devices")}
          </Link>
          {t(". An alpha that may change or break. T3 Code never installs Simlock.")}
        </>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={t("Simlock device hosts")}
        />
      }
    />
  );
}

function MeituanIntegrationBetaRow() {
  const t = useUiTranslation();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools, {
    reportFailure: false,
  });
  const scope = useOptionalSettingsScope();
  const canToggle =
    !scope ||
    scope.connectedEnvironments.length === 0 ||
    scope.connectedEnvironments.every(
      (environment) =>
        environment.serverConfig?.environment.capabilities.meituanIntegration === true,
    );

  const handleCheckedChange = async (checked: boolean) => {
    if (
      !checked &&
      !(await requestConfirmDialog(
        t(
          "Pause Meituan integration on this environment? Saved settings and history are retained. WeChat, GitHub and local tasks are unaffected.",
        ),
        { variant: "destructive" },
      ))
    ) {
      return;
    }
    const legacyRescanEnvironmentIds =
      checked && scope
        ? scope.connectedEnvironments
            .filter((environment) => {
              const capabilities = environment.serverConfig?.environment.capabilities;
              return (
                capabilities?.sourceControlToolMaintenance === true &&
                capabilities.toolStatusFollowsSettings !== true
              );
            })
            .map((environment) => environment.environmentId)
        : [];
    updateSettings(
      { meituanIntegrationEnabled: checked },
      legacyRescanEnvironmentIds.length > 0
        ? {
            onSaved: () => {
              for (const environmentId of legacyRescanEnvironmentIds) {
                void refreshTools({ environmentId, input: {} });
              }
            },
          }
        : undefined,
    );
  };

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("meituan-integration-beta")}
      settingKeys={["meituanIntegrationEnabled"]}
      description={
        settings.meituanIntegrationEnabled ? (
          <>
            {t("Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC.")}{" "}
            <Link to="/settings/meituan" className="underline underline-offset-2">
              {t("Configure Meituan integration")}
            </Link>
          </>
        ) : (
          t(
            "Connect Meituan Code, MEP ONES / MCM, DaXiang, Meituan Skills, and OIDC. Turning it off hides Meituan integration and pauses automatic activity while retaining saved settings and history.",
          )
        )
      }
      control={
        canToggle ? (
          <ScopedSwitch
            settingKeys={["meituanIntegrationEnabled"]}
            checked={settings.meituanIntegrationEnabled}
            onCheckedChange={(checked) => void handleCheckedChange(Boolean(checked))}
            aria-label={t("Enable Meituan integration")}
          />
        ) : (
          <span className="text-xs text-muted-foreground">{t("Server update required")}</span>
        )
      }
    />
  );
}
