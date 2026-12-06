import { msg } from "gt-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import {
  AgentFeedbackMode,
  type ComputerUseSnapshot,
  type DesktopComputerUseBridge,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useClientSettings } from "~/hooks/useSettings";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import {
  getComputerUseSnapshotStore,
  getDesktopComputerUseBridge,
  useDesktopComputerUseSnapshot,
} from "~/lib/desktopComputerUse";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { ComputerUseSessionSummary } from "../desktop/ComputerUseCoordinator";
import { Badge } from "../ui/badge";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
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

/** Features still settling in. */
export function LabsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt`Beta`}>
        <BoringSidebarRow />
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <LinkedEnvironmentsRow />
        <WorkflowsRow />
        <WorkflowSkippedRunsRow />
        <PromptSuggestionsRow />
        <McpGatewayRow />
        <SimlockHostsRow />
        <FastWorktreeCheckoutRow />
        <AgentFeedbackRow />
      </SettingsSection>
      <ComputerUseSettingsSection />
    </SettingsPageContainer>
  );
}

function ComputerUseSettingsSection() {
  const bridge = getDesktopComputerUseBridge();
  const snapshot = useDesktopComputerUseSnapshot(bridge);
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const supported = bridge && snapshot?.supported;

  async function run(command: () => Promise<void>) {
    setBusy(true);
    setFailed(false);
    await command().catch(() => setFailed(true));
    setBusy(false);
  }

  return (
    <SettingsSection id="desktop-computer-use" title={gt`Desktop`}>
      <SettingsRow
        {...searchableSetting("mac-computer-use")}
        description={
          supported ? (
            <T>
              Screenshots, accessibility tree contents, and readbacks in tool results may be sent to
              the selected model provider. External MCP clients may retain those results.
            </T>
          ) : (
            <T>Available only on supported local macOS installations of Y3 Code.</T>
          )
        }
        control={
          supported ? (
            <Switch
              aria-label={gt`macOS Computer Use (Experimental)`}
              checked={snapshot.enabled}
              disabled={busy || snapshot.stopPending}
              onCheckedChange={(enabled) =>
                run(() =>
                  getComputerUseSnapshotStore(bridge).update(() =>
                    bridge.computerUseSetEnabled(enabled),
                  ),
                )
              }
            />
          ) : undefined
        }
      >
        {supported ? (
          <p className="mt-2 max-w-2xl text-pretty text-xs text-muted-foreground">
            <T>
              Shell Full Access does not grant Computer Use. Terminals, System Settings, password
              managers, Y3 Code, and general clipboard tools are blocked.
            </T>
          </p>
        ) : null}
        {snapshot?.unsupportedReason === "INSTALL_NOT_PROTECTED" ? (
          <div role="alert" className="mt-2 space-y-1 text-xs">
            <p>
              <T>
                Computer Use did not start. Quit Y3 Code, protect the trusted installation in
                Terminal, then reopen it.
              </T>
            </p>
            <code className="block break-all">
              {
                'sudo chown -Rh root:wheel "/Applications/Y3 Code.app" && sudo chmod -R go-w "/Applications/Y3 Code.app" && sudo chflags uchg "/Applications/Y3 Code.app"'
              }
            </code>
          </div>
        ) : snapshot?.unsupportedReason === "MANIFEST_INTEGRITY_FAILED" ? (
          <p role="alert" className="mt-2 text-xs">
            <T>Computer Use Host integrity check failed. Reinstall Y3 Code from a trusted build.</T>
          </p>
        ) : failed ? (
          <p role="alert" className="mt-2 text-xs">
            <T>Could not update Computer Use. Check the local desktop host and try again.</T>
          </p>
        ) : null}
        {supported && snapshot.enabled ? (
          <div className="my-3 flex flex-col gap-4 border-t border-border pt-3 text-xs">
            {snapshot.hostConnected && !snapshot.supportsObserve ? (
              <p role="status" className="text-muted-foreground">
                <T>Permissions probe only (window observation disabled).</T>
              </p>
            ) : snapshot.supportsObserve && !snapshot.supportsControl ? (
              <p role="status" className="text-muted-foreground">
                <T>
                  Computer Use is read-only until safe delivery of control actions in the background
                  is verified.
                </T>
              </p>
            ) : null}
            {!snapshot.hostConnected ? (
              <p role="status">
                <T>The local Computer Use host is not connected.</T>
              </p>
            ) : null}
            <div className="flex flex-col gap-2">
              <h4 className="text-sm font-medium">
                <T>macOS host permissions</T>
              </h4>
              <div className="flex flex-wrap items-center gap-2">
                <T>Accessibility</T>
                <PermissionStatus granted={snapshot.permissions?.accessibility} />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(() => bridge.computerUseOpenSystemPermissionSettings("accessibility"))
                  }
                >
                  <T>Open Accessibility settings</T>
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <T>Screen Recording</T>
                <PermissionStatus granted={snapshot.permissions?.screenRecording} />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    run(() => bridge.computerUseOpenSystemPermissionSettings("screenRecording"))
                  }
                >
                  <T>Open Screen Recording settings</T>
                </Button>
              </div>
              <p className="text-muted-foreground wrap-anywhere">
                {snapshot.permissions?.responsibleBundleId
                  ? gt`Responsible bundle: ${{ bundle: snapshot.permissions.responsibleBundleId }}`
                  : gt`Responsible bundle unknown`}
              </p>
              {snapshot.permissions &&
              (!snapshot.permissions.accessibility || !snapshot.permissions.screenRecording) ? (
                <p className="text-muted-foreground">
                  <T>
                    If macOS already shows both permissions granted, quit and reopen Y3 Code to
                    relaunch the host, then refresh again.
                  </T>
                </p>
              ) : null}
              <div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !snapshot.hostConnected}
                  onClick={() =>
                    run(() =>
                      getComputerUseSnapshotStore(bridge).update(() =>
                        bridge.computerUseRefreshPermissions(),
                      ),
                    )
                  }
                >
                  <T>Refresh permissions</T>
                </Button>
              </div>
            </div>
            {snapshot.activeGrant || snapshot.stopPending ? (
              <ComputerUseSessionSummary bridge={bridge} snapshot={snapshot} />
            ) : null}
            <div className="flex flex-col gap-2">
              <h4 className="text-sm font-medium">
                <T>Local external MCP clients</T>
              </h4>
              <p className="text-muted-foreground">
                <T>
                  On this Mac, run <code>t3 computer-use mcp</code> as a local stdio MCP server.
                  Pass the short-lived, one-time code in the private{" "}
                  <code>Y3_COMPUTER_USE_PAIRING_CODE</code> environment variable. Do not put it in
                  command-line flags or save it in persistent configuration. This connection does
                  not work over LAN or relay.
                </T>
              </p>
              {snapshot.supportsObserve && snapshot.hostConnected && !snapshot.stopPending ? (
                <ComputerUsePairing
                  bridge={bridge}
                  activeExpiry={snapshot.externalPairing.activeCodeExpiresAt}
                  disabled={busy}
                />
              ) : null}
              {snapshot.externalPairing.activeConnections.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {snapshot.externalPairing.activeConnections.map((session) => (
                    <li
                      key={session.sessionId}
                      className="flex min-w-0 items-center justify-between gap-2"
                    >
                      <span className="wrap-anywhere">{session.clientName}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || snapshot.stopPending}
                        aria-label={gt`Revoke ${{ client: session.clientName }}`}
                        onClick={() =>
                          run(() =>
                            getComputerUseSnapshotStore(bridge).update(() =>
                              bridge.computerUseRevokeExternalSession(session.sessionId),
                            ),
                          )
                        }
                      >
                        <T>Revoke</T>
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">
                  <T>No external clients are connected.</T>
                </p>
              )}
            </div>
            <p className="text-muted-foreground">
              <T>
                If a native Y3 Codey session was already running when you enabled Computer Use,
                start a new session if its tool list does not update.
              </T>
            </p>
          </div>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}

function PermissionStatus({ granted }: { granted: boolean | undefined }) {
  return (
    <Badge variant="outline">
      {granted === undefined ? <T>Not checked</T> : granted ? <T>Granted</T> : <T>Not granted</T>}
    </Badge>
  );
}

function ComputerUsePairing({
  bridge,
  activeExpiry,
  disabled,
}: {
  bridge: DesktopComputerUseBridge;
  activeExpiry: ComputerUseSnapshot["externalPairing"]["activeCodeExpiresAt"];
  disabled: boolean;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<"mint-failed" | "copy-failed" | "copied" | null>(null);
  const [previousExpiry, setPreviousExpiry] = useState(activeExpiry);
  if (previousExpiry !== activeExpiry) {
    setPreviousExpiry(activeExpiry);
    if (pairing?.expiresAt === previousExpiry) setPairing(null);
  }
  const visiblePairing = pairing?.expiresAt === activeExpiry ? pairing : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the one-time code when its local expiry timer fires.
  useEffect(() => {
    if (!pairing) return;
    const expiry = setTimeout(
      () => setPairing(null),
      Math.max(0, Date.parse(pairing.expiresAt) - Date.now()),
    );
    return () => clearTimeout(expiry);
  }, [pairing]);

  async function mint() {
    setPairing(null);
    setFeedback(null);
    setBusy(true);
    await bridge.computerUseMintExternalPairing().then(
      ({ code, expiresAt }) => setPairing({ code, expiresAt }),
      () => setFeedback("mint-failed"),
    );
    setBusy(false);
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button size="sm" variant="outline" disabled={disabled || busy} onClick={mint}>
          <T>Generate one-time pairing code</T>
        </Button>
      </div>
      {visiblePairing ? (
        <div className="flex flex-wrap items-center gap-2">
          <code className="select-all wrap-anywhere">{visiblePairing.code}</code>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              writeTextToClipboard(visiblePairing.code).then(
                () => setFeedback("copied"),
                () => setFeedback("copy-failed"),
              )
            }
          >
            <T>Copy pairing code</T>
          </Button>
          <time className="text-muted-foreground" dateTime={visiblePairing.expiresAt}>
            {gt`Expires at ${{ time: formatDateTimeTimestamp(visiblePairing.expiresAt, timestampFormat) }}`}
          </time>
        </div>
      ) : null}
      {feedback === "mint-failed" ? (
        <p role="alert">
          <T>Could not generate a pairing code. Check the local desktop host and try again.</T>
        </p>
      ) : null}
      {visiblePairing && feedback === "copy-failed" ? (
        <p role="alert">
          <T>Could not copy the pairing code.</T>
        </p>
      ) : null}
      {visiblePairing && feedback === "copied" ? (
        <p role="status">
          <T>Pairing code copied.</T>
        </p>
      ) : null}
    </div>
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

function LinkedEnvironmentsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("linked-environments-beta")}
      settingKeys={["linkedEnvironmentsEnabled"]}
      description={
        <T>
          Let agents here work on your other machines, and theirs here. Turn it on for each machine,
          then link them in{" "}
          <Link to="/settings/connections" className="underline underline-offset-2">
            Connections
          </Link>
          . While off, nothing new starts over a link; running tasks finish.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["linkedEnvironmentsEnabled"]}
          checked={settings.linkedEnvironmentsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ linkedEnvironmentsEnabled: Boolean(checked) })
          }
          aria-label={gt`Linked environments`}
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

function PromptSuggestionsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("prompt-suggestions-beta")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={gt`Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.`}
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt`Suggest next prompt`}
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
      description={gt`Agents reach HTTP MCP servers through Y3 Code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.`}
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
          . An alpha that may change or break. Y3 Code never installs Simlock.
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
    "When you ask, agents show you a short report about Y3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report Y3 Code problems they hit on their own, such as a T3 tool that failed.",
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
