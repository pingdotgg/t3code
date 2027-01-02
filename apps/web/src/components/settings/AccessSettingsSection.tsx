import { useAtomValue } from "@effect/atom-react";
import {
  type AccessEnvironment,
  permissionRows,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import {
  ACCESS_SETTINGS,
  type AccessSettingId,
  accessSettingPresence,
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  createAccessSettingWriter,
  encryptionNeedsGuestLinksChoice,
  isAccessSettingSaving,
  tunnelOffQuestion,
  tunnelProblems,
} from "@t3tools/client-runtime/access-settings";
import {
  environmentWriteFailure,
  matrixState,
  matrixStateLabel,
} from "@t3tools/client-runtime/environment-matrix";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { cloudLinkCommands } from "../../cloud/linkEnvironmentAtoms";
import { cloudLinkStateAtom } from "../../cloud/cloudLinkState";
import { refreshManagedTunnelUsage } from "../../cloud/managedRelayState";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { isConfirmDialogActive, requestConfirmDialog } from "../../confirmDialog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentSession } from "../../state/session";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { useDelayedStatus } from "../../hooks/useDelayedStatus";
import { useLiveRefresh } from "../../hooks/useLiveRefresh";
import { GuestLinksEncryptionDialog } from "./GuestLinksEncryptionDialog";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { saveEnvironmentSettings } from "../../state/settingsWriter";

export const ACCESS_SETTINGS_SECTION_ID = "access-settings";

const settingsAtom = createAccessSettingsAtom({
  accessEnvironmentsAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  preparedConnectionValueAtom: environmentSession.preparedConnectionValueAtom,
  linkStateAtom: cloudLinkStateAtom,
  relayDiscoveryAtom: relayEnvironmentDiscovery.stateValueAtom,
  cloudConfigured: hasCloudPublicConfig,
});

const {
  save: saveSwitch,
  refreshLink,
  refreshLinks,
} = createAccessSettingWriter({
  registry: appAtomRegistry,
  settingsAtom,
  linkStateAtom: cloudLinkStateAtom,
  commands: cloudLinkCommands,
  saveSettings: async (environmentId, patch) =>
    saveEnvironmentSettings(environmentId, patch, await getMessages()),
  refreshRelayEnvironments: relayEnvironmentDiscovery.refresh,
  onTunnelsChanged: refreshManagedTunnelUsage,
});

/** One environment's part in the access settings, for its own T3 Connect row. */
export function useAccessSettingsEnvironment(environmentId: EnvironmentId) {
  return useAtomValue(settingsAtom).find(
    ({ environment }) => environment.environmentId === environmentId,
  );
}

const SEARCH_IDS = {
  approval: "connect-device-approval",
  encryption: "require-encryption",
  tunnel: "t3-connect",
  preview: "preview-tunnel",
  activity: "publish-agent-activity",
  webhooks: "hold-webhooks-while-offline",
} as const satisfies Record<AccessSettingId, string>;

/** Switches that write to every environment at once, and what this client may do on each. */
export function AccessSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const settings = useAtomValue(settingsAtom);
  const signedIn = useAtomValue(managedRelaySessionAtom) !== null;
  const [showsPermissions, setShowsPermissions] = useState(false);
  useLiveRefresh(refreshLinks, { key: "access-settings", intervalMs: null, refreshOnShow: true });
  const environments = settings.map(({ environment }) => environment);
  const summary = permissionsSummary(environments);
  const descriptions: Record<AccessSettingId, string> = {
    approval: gt`Devices that sign in to your T3 Connect account wait until someone already connected approves them.`,
    encryption: settings.some(
      ({ config }) =>
        config?.settings.requireEncryptedConnections && config.settings.guestSharingEnabled,
    )
      ? gt`Only the desktop and mobile apps, which encrypt end to end, can connect from other networks. Guest links are on and are not encrypted end to end.`
      : gt`Only the desktop and mobile apps, which encrypt end to end, can connect from other networks. Browsers then work only on the same machine or over Tailscale.`,
    tunnel: gt`Makes environments available to your other devices through T3 Connect.`,
    preview: gt`Lets other devices open an environment's local servers. Off: browser tabs stream from it instead.`,
    activity: gt`Sends activity to mobile notifications and Live Activities. Works without T3 Connect.`,
    webhooks: gt`Keeps webhook requests for up to 24 hours while an environment is offline, then delivers them.`,
  };
  return (
    <>
      {environments.length === 0 ? null : (
        <SettingsSection
          id={ACCESS_SETTINGS_SECTION_ID}
          title={gt`Settings`}
          description={gt`A change applies to every environment that is connected and allows it.`}
        >
          {ACCESS_SETTINGS.map(({ id }) => {
            const { title } = setting(SEARCH_IDS[id]);
            const presence = accessSettingPresence(id, settings);
            if (presence === "hidden") return null;
            if (id !== "approval" && id !== "encryption" && id !== "preview" && !signedIn) {
              return id === "tunnel" ? (
                <SettingsRow
                  key={id}
                  title={title}
                  description={descriptions[id]}
                  control={<SignInButton />}
                />
              ) : null;
            }
            return (
              <AccessSwitch
                key={id}
                id={id}
                title={title}
                description={presence === "checking" ? gt`Checking…` : descriptions[id]}
                settings={settings}
              />
            );
          })}
          {tunnelProblems(settings, m).map(({ environmentId, label, message, helpUrl }) => (
            <SettingsRow
              key={environmentId}
              title={gt`Tunnel not working`}
              description={label}
              status={
                <span className="block whitespace-pre-line text-destructive">
                  {message}{" "}
                  <a
                    href={helpUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-2"
                  >
                    <T>More info</T>
                  </a>
                </span>
              }
            />
          ))}
          {settings.map(({ environment: { environmentId, label }, linkFailure }) =>
            linkFailure === null ? null : (
              <SettingsRow
                key={environmentId}
                title={gt`Couldn't check T3 Connect`}
                description={label}
                status={
                  <span className="block text-destructive">
                    {errorDisplayMessage(linkFailure.error, m) ??
                      gt`The environment request failed.`}
                  </span>
                }
                control={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={linkFailure.retrying}
                    onClick={() => refreshLink(environmentId)}
                  >
                    {linkFailure.retrying ? gt`Checking…` : gt`Try again`}
                  </Button>
                }
              />
            ),
          )}
          <SettingsRow
            title={gt`Your permissions`}
            description={summary === null ? gt`Checking…` : m(summary)}
            control={
              <Button size="sm" variant="outline" onClick={() => setShowsPermissions(true)}>
                <T>Show</T>
              </Button>
            }
          />
        </SettingsSection>
      )}
      <Dialog open={showsPermissions} onOpenChange={setShowsPermissions}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Your permissions`}</DialogTitle>
            <DialogDescription>{gt`What this client may do on each environment.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Permissions environments={environments} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** On its own, because a build without T3 Connect has no account provider to ask. */
function SignInButton() {
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  return (
    <Button size="sm" variant="outline" onClick={openAuthPrompt}>
      <T>Sign in</T>
    </Button>
  );
}

function Permissions({
  environments,
}: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Table aria-label={gt`Your permissions`}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{gt`Permission`}</TableHead>
          {environments.map(({ environmentId, label }) => (
            <TableHead key={environmentId} scope="col">
              <span dir={textDirection(label)}>{label}</span>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {permissionRows(environments, m).map((row) => (
          <TableRow key={row.key}>
            <TableCell>{row.name}</TableCell>
            {environments.map((environment) => (
              <TableCell key={environment.environmentId}>
                {m(matrixStateLabel(matrixState(row, environment)))}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** The newest save of each switch. A toast can still be clicked while it closes, so its retry checks this. */
const latestSaves = new Map<AccessSettingId, symbol>();

function AccessSwitch(props: {
  readonly id: AccessSettingId;
  readonly title: string;
  readonly description: string;
  readonly settings: ReadonlyArray<AccessSettingsEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { id, title, settings } = props;
  const state = scopedSwitch(
    settings.flatMap((entry) => accessSettingTarget(id, entry) ?? []),
    m,
  );
  const saving = isAccessSettingSaving(id, settings);

  // Environments waiting for the answer about guest links.
  const [guestLinksChoice, setGuestLinksChoice] = useState<ReadonlyArray<AccessEnvironment> | null>(
    null,
  );

  const save = async (
    environments: ReadonlyArray<AccessEnvironment>,
    on: boolean,
    options?: { readonly turnOffGuestLinks?: boolean },
  ) => {
    const toastId = `access-setting-failed:${id}`;
    const current = Symbol();
    latestSaves.set(id, current);
    toastManager.close(toastId);
    const outcome = await saveSwitch(id, environments, on, m, options);
    const failure = environmentWriteFailure(outcome, m);
    if (failure === null || latestSaves.get(id) !== current) return;
    const unsaved = new Map(
      outcome.failed.map(({ environment }) => [environment.environmentId, environment]),
    );
    // One that got the value another way is done: a retry could only undo what was picked after.
    const release = appAtomRegistry.subscribe(
      settingsAtom,
      (entries) => {
        for (const entry of entries) {
          if (accessSettingTarget(id, entry)?.on === on) {
            unsaved.delete(entry.environment.environmentId);
          }
        }
        if (unsaved.size === 0) toastManager.close(toastId);
      },
      { immediate: true },
    );
    if (unsaved.size === 0) return release();
    toastManager.add({
      id: toastId,
      onClose: release,
      ...stackedThreadToast({
        type: "error",
        title: failure.title,
        description: failure.message,
        actionProps: {
          children: gt`Try again`,
          onClick: () => {
            // The toast stays above an open question, which may be about this switch.
            if (isConfirmDialogActive() || latestSaves.get(id) !== current) return;
            void save([...unsaved.values()], on, options);
          },
        },
      }),
    });
  };
  const change = async (on: boolean) => {
    const environments = state.writes(on);
    if (id === "encryption" && on && encryptionNeedsGuestLinksChoice(settings, environments)) {
      setGuestLinksChoice(environments);
      return;
    }
    const question =
      id === "tunnel" && !on
        ? tunnelOffQuestion(
            settings.filter(({ environment }) =>
              environments.some(({ environmentId }) => environmentId === environment.environmentId),
            ),
            m,
          )
        : null;
    if (question !== null) {
      const confirmed = await requestConfirmDialog(`${question.title}\n${question.message}`, {
        variant: "destructive",
      });
      if (confirmed !== true) return;
    }
    await save(environments, on);
  };
  const slow = useDelayedStatus(id, saving ? true : null, 500) !== null;
  return (
    <SettingsRow
      title={title}
      description={props.description}
      status={
        state.note === null ? null : (
          <span className="block whitespace-pre-line text-muted-foreground">
            {state.mixed ? state.note : (state.details ?? state.note)}
          </span>
        )
      }
      control={
        <div className="flex items-center gap-2">
          <span className="flex size-4 items-center justify-center">
            {slow ? <Spinner /> : null}
          </span>
          <Switch
            aria-label={title}
            aria-busy={saving}
            mixed={state.mixed}
            checked={state.value}
            disabled={state.disabled}
            onCheckedChange={(on) => {
              if (!saving) void change(on);
            }}
          />
          {id === "encryption" ? (
            <GuestLinksEncryptionDialog
              turningOn={guestLinksChoice === null ? null : "require-encryption"}
              onClose={() => setGuestLinksChoice(null)}
              onChoose={(choice) => {
                setGuestLinksChoice(null);
                void save(guestLinksChoice ?? [], true, {
                  turnOffGuestLinks: choice === "turn-off-other",
                });
              }}
            />
          ) : null}
        </div>
      }
    />
  );
}
