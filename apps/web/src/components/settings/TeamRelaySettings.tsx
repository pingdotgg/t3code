import { useAtomValue } from "@effect/atom-react";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { TEAM_RELAY_BUILT_IN } from "@t3tools/contracts/settings";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { Link } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages, msg } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Skeleton } from "../ui/skeleton";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import {
  ConfirmActionButton,
  FailureNote,
  LoadFailedRow,
  ROLE_LABELS,
  useTeamRelayAdmin,
} from "./teamRelayCommon";
import { GoogleSignInButton, googleSignInSupported } from "./TeamRelayGoogleSignIn";
import { TruSphereSignIn } from "../onboarding/TruSphereSignIn";

/**
 * Messaging (the org's Team Relay) for the selected environment: the relay URL, this server's key
 * and who it belongs to. People, bots, org admin and compliance are in Messaging.
 */
export function MessagingSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  if (environmentId === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="messaging" title={gt`Ping`}>
          <SettingsRow title={gt`Connect to an environment first`} />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <ConnectionSection key={environmentId} environmentId={environmentId} />
    </SettingsPageContainer>
  );
}

function ConnectionSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [url, setUrl] = useState(settings.teamRelayUrl);
  const status = useEnvironmentQuery(
    teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const canEdit = useAtomValue(teamRelayEnvironment.rotateKey.permissionAtom(environmentId));
  const rotate = useAtomCommand(teamRelayEnvironment.rotateKey, { label: "rotate Team Relay key" });
  const [failure, setFailure] = useState<string | null>(null);
  const trimmed = url.trim();
  const urlValid = trimmed === "" || /^wss?:\/\/[^\s]+$/.test(trimmed);

  const appliedUrl = useRef(settings.teamRelayUrl);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the status comes from the server, which reads the relay URL setting; re-read it once the saved URL reaches the server
  useEffect(() => {
    if (appliedUrl.current === settings.teamRelayUrl) return;
    appliedUrl.current = settings.teamRelayUrl;
    status.refresh();
  }, [settings.teamRelayUrl, status]);

  const saveUrl = () => {
    if (!urlValid) return;
    updateSettings({ teamRelayUrl: trimmed });
  };
  const rotateKey = async () => {
    setFailure(null);
    const result = await rotate({ environmentId, input: {} });
    if (result._tag !== "Success")
      setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  const current = status.data;
  // A release build hides the address fields because its server starts with the org's relay.
  // A server without it (a dev server run from source, or an older or separate install) still
  // needs them, or "Not connected" would have no way out.
  const showAddressFields = !TEAM_RELAY_BUILT_IN || settings.teamRelayUrl.trim() === "";
  return (
    <>
      <SettingsSection id={searchableSetting("messaging").id} title={gt`Ping`}>
        {showAddressFields ? (
          <>
            <SettingsRow
              serverScoped
              settingKeys={["teamRelayUrl"]}
              title={gt`Relay URL`}
              description={gt`The wss:// address of your org's Team Relay.`}
              control={
                <div className="flex w-full items-center gap-2 sm:w-auto">
                  <div className="min-w-0 flex-1 sm:w-72 sm:flex-none">
                    <Input
                      aria-label={gt`Relay URL`}
                      placeholder="wss://relay.example.com"
                      value={url}
                      onChange={(event) => setUrl(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") saveUrl();
                      }}
                    />
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!urlValid || trimmed === settings.teamRelayUrl}
                    onClick={saveUrl}
                  >
                    <T>Save</T>
                  </Button>
                </div>
              }
            >
              {urlValid ? null : (
                <p className="px-4 pb-3 text-destructive text-xs">{gt`Use a wss:// or ws:// address.`}</p>
              )}
            </SettingsRow>
            <GoogleClientIdRow />
            <TruSphereUrlRow />
          </>
        ) : null}
        {current === null && status.isPending ? (
          <div className="grid gap-3 px-4 py-3">
            <Skeleton className="h-4 w-40" />
          </div>
        ) : current === null ? (
          <LoadFailedRow
            title={gt`Could not read the Ping status`}
            error={status.error}
            onRetry={status.refresh}
          />
        ) : (
          <>
            <StatusRows
              status={current}
              canEdit={canEdit}
              onRotate={rotateKey}
              webhooks={settings.pingFeatures?.webhooks === true}
              onCheckAgain={status.refresh}
              failure={failure}
            />
            <TruSphereConnectionRow
              environmentId={environmentId}
              status={current}
              onReturn={status.refresh}
            />
            {current.state === "unbound" ? (
              <>
                <TruSphereSignInRow environmentId={environmentId} onReturn={status.refresh} />
                <BindWithGoogleRow environmentId={environmentId} status={current} />
              </>
            ) : null}
          </>
        )}
      </SettingsSection>
      {current?.state === "connected" ? (
        <>
          <RemoteAccessSection />
          <PresenceSection />
          <LinkPreviewsSection />
          <CommsLinkSection />
        </>
      ) : null}
    </>
  );
}

function RemoteAccessSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection title={gt`Phone access`}>
      <SettingsRow
        serverScoped
        {...setting("team-relay-remote-access")}
        title={gt`Reach this computer from your phone`}
        settingKeys={["teamRelayRemoteAccess"]}
        description={gt`Sign in to The Hub on your phone with your work account, and this computer appears there. Only your own phones can connect.`}
        control={
          <ScopedSwitch
            settingKeys={["teamRelayRemoteAccess"]}
            checked={settings.teamRelayRemoteAccess}
            onCheckedChange={(checked) =>
              updateSettings({ teamRelayRemoteAccess: Boolean(checked) })
            }
            aria-label={gt`Reach this computer from your phone`}
          />
        }
      />
    </SettingsSection>
  );
}

/** What others see of this person: their status and how far they've read. */
function PresenceSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsSection title={gt`Presence and read receipts`}>
      <SettingsRow
        serverScoped
        {...setting("messaging-presence")}
        title={gt`Do Not Disturb`}
        settingKeys={["messagingDoNotDisturb"]}
        description={
          settings.messagingDoNotDisturbFromStatus === null
            ? gt`Others see you as busy, and Ping doesn't notify you.`
            : settings.messagingDoNotDisturbFromStatus.timed &&
                settings.messagingDoNotDisturbFromStatus.until !== null
              ? gt`On until ${{ time: new Date(settings.messagingDoNotDisturbFromStatus.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }}. Others see you as busy, and Ping doesn't notify you.`
              : gt`On until your status clears. Others see you as busy, and Ping doesn't notify you.`
        }
        control={
          <ScopedSwitch
            settingKeys={["messagingDoNotDisturb"]}
            checked={settings.messagingDoNotDisturb}
            onCheckedChange={(checked) =>
              updateSettings({ messagingDoNotDisturb: Boolean(checked) })
            }
            aria-label={gt`Do Not Disturb`}
          />
        }
      />
      {settings.pingFeatures.slashCommands ? (
        <SettingsRow
          serverScoped
          title={gt`Appear away`}
          settingKeys={["messagingAway"]}
          description={gt`Others see you as away until you turn this off. /away and /active in Ping change it too.`}
          control={
            <ScopedSwitch
              settingKeys={["messagingAway"]}
              checked={settings.messagingAway}
              onCheckedChange={(checked) => updateSettings({ messagingAway: Boolean(checked) })}
              aria-label={gt`Appear away`}
            />
          }
        />
      ) : null}
      <SettingsRow
        serverScoped
        title={gt`Send read receipts`}
        settingKeys={["messagingReadReceipts"]}
        description={gt`Show people when you've read their messages. Turning this off also hides when they've read yours.`}
        control={
          <ScopedSwitch
            settingKeys={["messagingReadReceipts"]}
            checked={settings.messagingReadReceipts}
            onCheckedChange={(checked) =>
              updateSettings({ messagingReadReceipts: Boolean(checked) })
            }
            aria-label={gt`Send read receipts`}
          />
        }
      />
    </SettingsSection>
  );
}

/** Nothing until the feature is on in Labs, so there is no switch that does nothing. */
function LinkPreviewsSection() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.pingFeatures.linkPreviews) return null;
  return (
    <SettingsSection title={gt`Link previews`}>
      <SettingsRow
        serverScoped
        title={gt`Show link previews`}
        settingKeys={["messagingLinkPreviews"]}
        description={gt`This computer visits each linked page to show its title and picture. The site sees this computer's internet address, not who you are.`}
        control={
          <ScopedSwitch
            settingKeys={["messagingLinkPreviews"]}
            checked={settings.messagingLinkPreviews}
            onCheckedChange={(checked) =>
              updateSettings({ messagingLinkPreviews: Boolean(checked) })
            }
            aria-label={gt`Show link previews`}
          />
        }
      />
    </SettingsSection>
  );
}

function GoogleClientIdRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [clientId, setClientId] = useState(settings.teamRelayGoogleClientId);
  const trimmed = clientId.trim();
  return (
    <SettingsRow
      serverScoped
      settingKeys={["teamRelayGoogleClientId"]}
      title={gt`Google client ID`}
      description={gt`The OAuth web client your relay accepts. Leave empty to hide Google sign-in.`}
      control={
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="min-w-0 flex-1 sm:w-72 sm:flex-none">
            <Input
              aria-label={gt`Google client ID`}
              placeholder="1234-abc.apps.googleusercontent.com"
              value={clientId}
              onChange={(event) => setClientId(event.currentTarget.value)}
            />
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={trimmed === settings.teamRelayGoogleClientId}
            onClick={() => updateSettings({ teamRelayGoogleClientId: trimmed })}
          >
            <T>Save</T>
          </Button>
        </div>
      }
    />
  );
}

/** TruSphere's https address; http only works for localhost. */
const truSphereUrlValid = (value: string) =>
  value === "" ||
  /^https:\/\/[^\s]+$/.test(value) ||
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(value);

function TruSphereUrlRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [url, setUrl] = useState(settings.teamRelayTruSphereUrl);
  const trimmed = url.trim();
  const valid = truSphereUrlValid(trimmed);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["teamRelayTruSphereUrl"]}
      title={gt`TruSphere URL`}
      description={gt`Your org's TruSphere, for signing in with your work Google account there. Leave empty to hide TruSphere sign-in.`}
      control={
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="min-w-0 flex-1 sm:w-72 sm:flex-none">
            <Input
              aria-label={gt`TruSphere URL`}
              placeholder="https://trusphere.example.com"
              value={url}
              onChange={(event) => setUrl(event.currentTarget.value)}
            />
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={!valid || trimmed === settings.teamRelayTruSphereUrl}
            onClick={() => updateSettings({ teamRelayTruSphereUrl: trimmed })}
          >
            <T>Save</T>
          </Button>
        </div>
      }
    >
      {valid ? null : (
        <p className="px-4 pb-3 text-destructive text-xs">{gt`Use an https:// address.`}</p>
      )}
    </SettingsRow>
  );
}

/**
 * Binds this server's key through TruSphere's Google login in the system browser. TruSphere
 * returns the token to this server on 127.0.0.1, so it works where T3 Code runs on this computer.
 */
function TruSphereSignInRow({
  environmentId,
  onReturn,
}: {
  readonly environmentId: EnvironmentId;
  readonly onReturn: () => void;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  if (settings.teamRelayTruSphereUrl === "") return null;
  return (
    <SettingsRow
      title={gt`Sign in with TruSphere`}
      description={gt`Binds this server's key to your relay account with your work Google account, in your browser. From another computer, TruSphere shows a code to paste here.`}
    >
      <div className="px-4 pb-3">
        <TruSphereSignIn environmentId={environmentId} onReturn={onReturn} onSignedIn={onReturn} />
      </div>
    </SettingsRow>
  );
}

/**
 * This server's TruSphere binding, which signed calls to TruSphere need. A server signed in to
 * Messaging before the binding existed, or whose bind failed, connects here without signing out.
 */
function TruSphereConnectionRow({
  environmentId,
  status,
  onReturn,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
  readonly onReturn: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const binding = status.truSphereBinding;
  if (settings.teamRelayTruSphereUrl === "" || binding === undefined) return null;
  const connected = binding.state === "bound";
  const expires =
    binding.expiresAt === null
      ? null
      : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(binding.expiresAt);
  const description = connected
    ? expires === null
      ? gt`This server can reach TruSphere for you.`
      : gt`This server can reach TruSphere for you until ${{ date: expires }}. It renews on its own.`
    : binding.state === "expired"
      ? gt`The connection expired. Connect again to keep using TruSphere here.`
      : binding.state === "key-changed"
        ? gt`This server's key changed since it connected. Connect again.`
        : binding.state === "trusphere-changed"
          ? gt`The TruSphere URL changed since this server connected. Connect again.`
          : gt`Features that use TruSphere need this server to be connected. You stay signed in to Ping.`;
  const failure = binding.lastFailure;
  const failureText =
    connected || failure === null
      ? null
      : failure.step === "relay"
        ? failure.reason === "unreachable"
          ? gt`The last try failed: Ping couldn't be reached.`
          : gt`The last try failed: Ping wouldn't vouch for this server (${{ code: failure.code ?? `HTTP ${failure.status ?? "?"}` }}).`
        : failure.reason === "refused"
          ? gt`The last try failed: TruSphere refused it (${{ code: failure.code ?? `HTTP ${failure.status ?? "?"}` }}).`
          : failure.reason === "unreachable"
            ? gt`The last try failed: TruSphere couldn't be reached.`
            : failure.reason === "no-trusphere-url"
              ? gt`The last try failed: no TruSphere URL was set.`
              : failure.reason === "no-relay-key"
                ? gt`The last try failed: this server had no Ping key yet.`
                : gt`The last try failed.`;
  return (
    <SettingsRow
      {...setting("trusphere-connection")}
      data-testid="trusphere-connection"
      title={gt`TruSphere connection`}
      status={
        connected ? (
          <Badge variant="success">
            <T>Connected</T>
          </Badge>
        ) : (
          <Badge variant="warning">
            <T>Not connected</T>
          </Badge>
        )
      }
      description={description}
    >
      <div className="flex flex-col gap-2 px-4 pb-3">
        {failureText ? (
          <p className="text-destructive text-xs" role="alert">
            {failureText}
          </p>
        ) : null}
        {connected ? null : (
          <TruSphereSignIn
            environmentId={environmentId}
            onReturn={onReturn}
            onSignedIn={onReturn}
            truSphereOnly
          />
        )}
      </div>
    </SettingsRow>
  );
}

/** Binds this server's key to the person who signs in, with the key's bind nonce. */
function BindWithGoogleRow({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
}) {
  const gt = useGT();
  const settings = useScopedSettings();
  const admin = useTeamRelayAdmin(environmentId);
  const clientId = settings.teamRelayGoogleClientId;
  const nonce = status.googleNonces?.bind;
  // Google only accepts registered page origins, which T3 servers don't have; TruSphere's login does.
  if (clientId === "" || !nonce || settings.teamRelayTruSphereUrl !== "") return null;
  const bind = (idToken: string) => void admin.act({ _tag: "bindGoogle", idToken });
  return (
    <SettingsRow
      title={gt`Sign in with Google`}
      description={
        googleSignInSupported()
          ? gt`Binds this server's key to your relay account. Use your work Google account.`
          : gt`Google sign-in works in a browser. Open this server in T3 Code on the web and sign in there; the key is the same.`
      }
      control={
        googleSignInSupported() && !admin.busy ? (
          <GoogleSignInButton clientId={clientId} nonce={nonce} onToken={bind} />
        ) : null
      }
    >
      <FailureNote failure={admin.failure} />
    </SettingsRow>
  );
}

function StatusRows({
  status,
  canEdit,
  onRotate,
  webhooks,
  onCheckAgain,
  failure,
}: {
  readonly status: TeamRelayStatus;
  readonly canEdit: boolean;
  readonly onRotate: () => void;
  readonly webhooks: boolean;
  readonly onCheckAgain: () => void;
  readonly failure: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (status.state === "not-configured") {
    return (
      <SettingsRow
        title={gt`Not connected`}
        description={gt`Enter the relay URL to create this server's key.`}
      />
    );
  }
  const badge =
    status.state === "connected" ? (
      <Badge variant="success">
        <T>Connected</T>
      </Badge>
    ) : status.state === "unbound" ? (
      <Badge variant="warning">
        <T>Waiting for an admin</T>
      </Badge>
    ) : (
      <Badge variant="destructive">
        <T>Unreachable</T>
      </Badge>
    );
  const description =
    status.state === "connected" && status.identity
      ? gt`Signed in as ${{ name: status.identity.displayName }} (${{ email: status.identity.email }}) · ${{ role: messages(ROLE_LABELS[status.identity.orgRole]) }}`
      : status.state === "unbound"
        ? gt`The relay doesn't know this key yet. Ask a relay Admin to add it to your account.`
        : (status.detail ?? gt`The relay couldn't be reached.`);
  return (
    <>
      <SettingsRow
        title={gt`Status`}
        status={badge}
        description={description}
        control={
          status.state === "connected" ? undefined : (
            <Button size="xs" variant="outline" onClick={onCheckAgain}>
              <T>Check again</T>
            </Button>
          )
        }
      />
      {status.pubkey ? (
        <SettingsRow
          title={gt`This server's key`}
          description={<code className="break-all text-xs">{status.pubkey}</code>}
          control={
            <div className="flex items-center gap-2">
              <CopyKeyButton pubkey={status.pubkey} />
              <ConfirmActionButton
                label={<T>Replace key</T>}
                title={gt`Replace this server's key?`}
                description={
                  webhooks
                    ? gt`Replacing this key stops Ping until you sign in again or an admin adds the new key. All Ping webhook URLs made on this computer will stop working. The old key cannot be recovered.`
                    : gt`This server gets a new key that the relay doesn't know yet, so Ping stops working here until you sign in again or an Admin adds the new key to your account. The old key is deleted and can't be brought back.`
                }
                disabled={!canEdit}
                onConfirm={onRotate}
              />
            </div>
          }
        >
          {failure ? <p className="px-4 pb-3 text-destructive text-xs">{failure}</p> : null}
        </SettingsRow>
      ) : null}
    </>
  );
}

function CopyKeyButton({ pubkey }: { readonly pubkey: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "Team Relay key",
      unavailableMessage: msg("Clipboard API is unavailable while copying the key."),
      failureMessage: msg("Failed to copy the key to the clipboard."),
    },
  });
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Copy key`}
      onClick={() => copyToClipboard(pubkey, undefined)}
    >
      {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
}

/** People, bots, org admin and compliance live in Messaging; Settings keeps the connection. */
function CommsLinkSection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsSection id={searchableSetting("messaging-comms").id} title={gt`Ping workspace`}>
      <SettingsRow
        title={gt`People, bots and org admin`}
        description={gt`Manage people, roles, groups, bots, org settings and compliance in Ping.`}
        control={
          <Button size="xs" variant="outline" render={<Link to="/ping/chat" />}>
            <T>Open Ping</T>
          </Button>
        }
      />
    </SettingsSection>
  );
}
