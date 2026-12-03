import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { Fragment, useRef, useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { m as resolveNow, type MessageResolver } from "../../i18n/messages";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import {
  AuthSettingsWriteScope,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type DeviceServiceState,
  type EasDeviceHostConfig,
  type EnvironmentId,
  type ServerSettingsPatch,
  type SimlockDeviceHostConfig,
  type SshDeviceHostConfig,
} from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon, CopyIcon, MoreVertical, PlusIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";

import { cn, randomUUID } from "../../lib/utils";
import { deviceEnvironment } from "../../state/device";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AndroidIcon, AppleIcon } from "../Icons";
import {
  ANCHORED_COPY_TOAST_TIMEOUT_MS,
  showAnchoredCopyErrorToast,
} from "../ui/anchoredCopyToast";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { incompleteListings } from "../device/DeviceSetup";
import { DeviceHostEditor } from "./DeviceHostEditor";
import {
  updateDeviceHosts,
  groupDeviceHosts,
  type DeviceHostGroup,
} from "./deviceHostsSettings.logic";
import { EasDeviceHostEditor } from "./EasDeviceHostEditor";
import {
  easSessionLimits,
  newEasDeviceHost,
  updateEasDeviceHosts,
} from "./easDeviceHostsSettings.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { SimlockDeviceHostEditor } from "./SimlockDeviceHostEditor";
import {
  newSimlockDeviceHost,
  planSimlockDeviceHostSave,
  simlockLeaseLimits,
  updateSimlockDeviceHosts,
  type SimlockTokenEntry,
} from "./simlockDeviceHostsSettings.logic";
import { useHostConnectionChecks } from "./useHostConnectionChecks";

const deviceHostStatesAtom = environmentAtomList("web-device-host-states", (environmentId) =>
  deviceEnvironment.state({ environmentId, input: {} }),
);

const failureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (thrownErrorMessage(error, resolveNow) ?? error.message)
    : String(error);
};

/** Something on one environment that is in progress or needs a fix; a working source has none. */
interface SourceStatus {
  readonly tone: "pending" | "warning" | "error";
  readonly label: string;
  readonly detail?: string | undefined;
  readonly action?: { readonly label: string; readonly run: () => void } | undefined;
}

/** A source on one environment whose devices are on. */
interface SourceEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly added: boolean;
  readonly status?: SourceStatus | undefined;
  /** Unknown until the environment's hub has reached the source. */
  readonly platforms?: ReadonlyArray<DevicePlatformAvailability> | undefined;
}

interface SourceRow {
  readonly key: string;
  readonly title: string;
  readonly kind?: string;
  readonly description: ReactNode;
  readonly environments: ReadonlyArray<SourceEnvironment>;
  /**
   * One machine or account every environment reaches the same way (an SSH host, Expo, a Simlock
   * pool), so its platforms are the same for all of them. Local simulators differ per machine.
   */
  readonly shared: boolean;
  readonly actions?: ReactNode;
}

type Editing =
  | {
      readonly kind: "ssh";
      readonly host: SshDeviceHostConfig;
      readonly original: SshDeviceHostConfig | null;
      /** Limits the save to these environments, for a host that differs between them. */
      readonly only?: ReadonlySet<EnvironmentId>;
    }
  | {
      readonly kind: "eas";
      readonly host: EasDeviceHostConfig;
      readonly isNew: boolean;
      /** Where the editor checks the Expo account: an environment that holds the host. */
      readonly environmentId: EnvironmentId;
    }
  | { readonly kind: "simlock"; readonly host: SimlockDeviceHostConfig; readonly isNew: boolean };

/** What a configured host is doing on one environment, when it is not simply working. */
function hostStatus(
  state: DeviceServiceState | undefined,
  hostId: string,
  resolve: MessageResolver = resolveNow,
): SourceStatus | undefined {
  if (!state) return { tone: "pending", label: resolve(msg("Loading")) };
  const status = state.hostStatuses[hostId];
  switch (status?.status) {
    case "ready": {
      const incomplete = incompleteListings(status);
      if (incomplete.length === 0) return undefined;
      const label =
        incomplete.length > 1
          ? resolve(msg("Device list may be incomplete"))
          : incomplete[0] === "ios"
            ? resolve(msg("iOS list may be incomplete"))
            : resolve(msg("Android list may be incomplete"));
      return { tone: "warning", label, detail: status.detail };
    }
    case "installing":
    case "starting":
      return { tone: "pending", label: resolve(msg("Starting")), detail: status.detail };
    case "failed":
      return {
        tone: "error",
        label: resolve(msg({ context: "device host status" })`Failed`),
        detail: status.detail,
      };
    default:
      return undefined;
  }
}

const hostPlatforms = (state: DeviceServiceState | undefined, hostId: string) =>
  state?.hosts.find((host) => host.id === hostId)?.platforms;

/**
 * Every device source the selected environments can open, one row each. A source configured on
 * several environments is one row; how it stands on each lives in the row's breakdown.
 */
export function DeviceSourcesSettings(props: {
  readonly supportsEas: boolean;
  readonly supportsSimlock: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope, environments, connectedEnvironments, environment: primary } = useSettingsScope();
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const list = useAtomCommand(deviceEnvironment.list, { reportFailure: false });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const label = (environment: (typeof environments)[number]) =>
    settingsScopeEnvironmentLabel(environment, environments);
  const targets = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: label(environment),
    connected: environment.connection.phase === "connected",
  }));
  const { testConnection } = useHostConnectionChecks(targets);
  const ids = connectedEnvironments.map((environment) => environment.environmentId);
  const results = useAtomValue(deviceHostStatesAtom(environmentIdsKey(ids)));
  const members = connectedEnvironments.map((environment, index) => {
    const result = results[index];
    return {
      environmentId: environment.environmentId,
      label: label(environment),
      settings: environment.serverConfig?.settings,
      state: result ? Option.getOrUndefined(AsyncResult.value(result)) : undefined,
    };
  });
  // Environments with devices off are left out: the switch above already says so.
  const active = members.filter((member) => member.settings?.enableDeviceSupport);
  const simlockEnabled = members.some((member) => member.settings?.simlockDeviceHostsEnabled);
  // Like every scoped setting, a change reaches the connected environments and skips the rest.
  const disabled = projectScope || busy || members.length === 0;

  /** Writes one settings patch per environment; reports the environments it could not change. */
  const write = async (
    patches: ReadonlyArray<{ environmentId: EnvironmentId; patch: ServerSettingsPatch }>,
    failedTitle: string,
  ) => {
    if (projectScope) return false;
    const name = (environmentId: EnvironmentId) =>
      members.find((member) => member.environmentId === environmentId)?.label ?? environmentId;
    const unwritable = patches.filter(
      (patch) => !readEnvironmentScope(patch.environmentId, AuthSettingsWriteScope),
    );
    if (unwritable.length > 0) {
      toastManager.add({
        type: "error",
        title: failedTitle,
        description: gt`This connection cannot change settings on ${{ environments: unwritable.map((patch) => name(patch.environmentId)).join(", ") }}.`,
      });
      return false;
    }
    setBusy(true);
    const outcomes = await Promise.all(
      patches.map((patch) =>
        update({ environmentId: patch.environmentId, input: { patch: patch.patch } }),
      ),
    );
    setBusy(false);
    const failed = patches.flatMap((patch, index) => {
      const outcome = outcomes[index];
      return outcome && outcome._tag === "Failure"
        ? [`${name(patch.environmentId)}: ${failureMessage(outcome.cause)}`]
        : [];
    });
    if (failed.length === 0) return true;
    toastManager.add({ type: "error", title: failedTitle, description: failed.join("\n") });
    return false;
  };

  const saveSsh = async (
    host: SshDeviceHostConfig,
    remove: boolean,
    original = host,
    only?: ReadonlySet<EnvironmentId>,
  ) => {
    try {
      const saved = await write(
        members
          .filter((member) => !only || only.has(member.environmentId))
          .map((member) => ({
            environmentId: member.environmentId,
            patch: {
              deviceHosts: updateDeviceHosts(
                member.settings?.deviceHosts ?? [],
                host,
                remove,
                original,
              ),
            },
          })),
        remove ? gt`Device host not removed everywhere` : gt`Device host not saved everywhere`,
      );
      if (saved) setEditing(null);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Device host not saved`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveNow) ?? error.message)
            : String(error),
      });
    }
  };

  const saveEas = async (
    host: EasDeviceHostConfig,
    remove: boolean,
    previous?: EasDeviceHostConfig,
  ) => {
    const keepToken = previous !== undefined && host.accessToken === previous.accessToken;
    const saved = await write(
      members.map((member) => ({
        environmentId: member.environmentId,
        patch: {
          easDeviceHosts: updateEasDeviceHosts(
            member.settings?.easDeviceHosts ?? [],
            host,
            remove,
            keepToken,
          ),
        },
      })),
      remove ? gt`Expo host not removed everywhere` : gt`Expo host not saved everywhere`,
    );
    if (saved) setEditing(null);
  };

  const simlockEnvironments = members.map((member) => ({
    environmentId: member.environmentId,
    label: member.label,
    hosts: member.settings?.simlockDeviceHosts ?? [],
  }));
  const saveSimlock = async (
    host: SimlockDeviceHostConfig,
    tokens: ReadonlyMap<EnvironmentId, SimlockTokenEntry>,
  ) => {
    const plan = planSimlockDeviceHostSave(simlockEnvironments, host, tokens);
    if ("problem" in plan) return;
    const saved = await write(
      plan.patches.map((patch) => ({
        environmentId: patch.environmentId,
        patch: { simlockDeviceHosts: patch.hosts },
      })),
      gt`Simlock host not saved everywhere`,
    );
    if (saved) setEditing(null);
  };
  const removeSimlock = (host: SimlockDeviceHostConfig) =>
    void write(
      simlockEnvironments
        .filter((environment) => environment.hosts.some((candidate) => candidate.id === host.id))
        .map((environment) => ({
          environmentId: environment.environmentId,
          patch: { simlockDeviceHosts: updateSimlockDeviceHosts(environment.hosts, host, true) },
        })),
      gt`Simlock host not removed everywhere`,
    );

  const [testingHosts, setTestingHosts] = useState<ReadonlySet<string>>(new Set());
  const testSsh = async ({ host, members }: DeviceHostGroup) => {
    const check = testConnection(host);
    if (!check) return;
    // Every member's id, so the row that remains after an environment drops out stays pending.
    const ids = members.map((member) => member.host.id);
    setTestingHosts((current) => new Set([...current, ...ids]));
    const checked = await check.finally(() =>
      setTestingHosts((current) => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      }),
    );
    const failed = targets.filter((target) => checked[target.environmentId]?.status === "failed");
    toastManager.add({
      type: failed.length ? "error" : "success",
      title: failed.length
        ? gt`${plural(
            { count: failed.length },
            {
              one: part`${{ host: host.label }}: ${{ count: failed.length }} of ${{ total: targets.length }} environments failed`,
              other: part`${{ host: host.label }}: ${{ count: failed.length }} of ${{ total: targets.length }} environments failed`,
            },
          )}`
        : gt`${{ host: host.label }}: connection checks passed`,
      description: failed.length
        ? failed
            .map((target) => {
              const result = checked[target.environmentId];
              return `${target.label}: ${result?.status === "failed" ? result.error : gt({ context: "connection check result" })`failed`}`;
            })
            .join("\n")
        : gt`Connected or already available locally on each selected environment.`,
    });
  };

  const retry = (environmentId: EnvironmentId, hostId: string) =>
    void list({ environmentId, input: { retryHostId: hostId } });

  const rowActions = (onEdit: () => void, onRemove: () => void, extra?: ReactNode) => (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={onEdit}>
        <T>Edit</T>
      </Button>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              disabled={disabled}
              aria-label={gt`More`}
            />
          }
        >
          <MoreVertical />
        </MenuTrigger>
        <MenuPopup align="end">
          {extra}
          <MenuItem variant="destructive" onClick={onRemove}>
            {gt({ context: "verb, removes a device source" })`Remove`}
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );

  const rows: SourceRow[] = [];

  rows.push({
    key: "local",
    shared: false,
    title: gt`Local simulators`,
    description:
      members.length > 1
        ? gt`Simulators and emulators installed on each environment's own machine.`
        : gt`Simulators and emulators installed on this environment's machine.`,
    environments: active.map((member) => {
      const local = member.state?.hosts.find((host) => host.kind === "local");
      const status = local
        ? hostStatus(member.state, local.id, m)
        : hostStatus(member.state, "", m);
      return {
        environmentId: member.environmentId,
        label: member.label,
        added: true,
        platforms: local?.platforms,
        status:
          status?.tone === "error"
            ? {
                ...status,
                action: {
                  label: gt`Refresh`,
                  run: () => void list({ environmentId: member.environmentId, input: {} }),
                },
              }
            : status,
      };
    }),
  });

  const grouped = groupDeviceHosts(
    members.map((member) => ({
      environmentId: member.environmentId,
      label: member.label,
      hosts: member.settings?.deviceHosts ?? [],
    })),
  );
  const sshGroups =
    grouped ??
    // Hosts that cannot be matched across environments stay one row per environment.
    members.flatMap((member) =>
      (member.settings?.deviceHosts ?? []).map((host) => ({
        host,
        members: [{ environmentId: member.environmentId, label: member.label, host }],
      })),
    );
  for (const group of sshGroups) {
    const host = group.host;
    const holders = new Set(group.members.map((member) => member.environmentId));
    const testing = group.members.some((member) => testingHosts.has(member.host.id));
    rows.push({
      key: `ssh:${host.id}:${group.members.map((member) => member.environmentId).join(",")}`,
      shared: true,
      title: host.label,
      kind: "SSH",
      description: host.target,
      environments: active.map((member) => {
        const held = group.members.find(
          (candidate) => candidate.environmentId === member.environmentId,
        );
        if (!held)
          return { environmentId: member.environmentId, label: member.label, added: false };
        const status = testing
          ? ({ tone: "pending", label: gt`Testing connection` } as const)
          : hostStatus(member.state, held.host.id, m);
        return {
          environmentId: member.environmentId,
          label: member.label,
          added: true,
          platforms: hostPlatforms(member.state, held.host.id),
          status:
            status?.tone === "error" && member.state?.supportsHostRetry
              ? {
                  ...status,
                  label: gt`Can't connect`,
                  action: {
                    label: gt`Retry`,
                    run: () => retry(member.environmentId, held.host.id),
                  },
                }
              : status,
        };
      }),
      actions: rowActions(
        () =>
          setEditing({ kind: "ssh", host, original: host, ...(grouped ? {} : { only: holders }) }),
        () => void saveSsh(host, true, host, holders),
        <MenuItem onClick={() => void testSsh(group)}>
          <T>Test connection</T>
        </MenuItem>,
      ),
    });
  }

  if (props.supportsEas) {
    const easHosts = new Map<string, EasDeviceHostConfig>();
    for (const member of members)
      for (const host of member.settings?.easDeviceHosts ?? [])
        if (!easHosts.has(host.id)) easHosts.set(host.id, host);
    for (const host of easHosts.values()) {
      const holders = members.filter((member) =>
        (member.settings?.easDeviceHosts ?? []).some((candidate) => candidate.id === host.id),
      );
      const [firstHolder] = holders;
      if (!firstHolder) continue;
      const checkOn = (
        holders.find((member) => member.environmentId === primary?.environmentId) ?? firstHolder
      ).environmentId;
      rows.push({
        key: `eas:${host.id}`,
        shared: true,
        title: host.label,
        kind: "Expo",
        description: easSessionLimits(host, m),
        environments: active.map((member) => {
          const added = (member.settings?.easDeviceHosts ?? []).some(
            (candidate) => candidate.id === host.id,
          );
          return {
            environmentId: member.environmentId,
            label: member.label,
            added,
            ...(added
              ? {
                  status: hostStatus(member.state, host.id, m),
                  platforms: hostPlatforms(member.state, host.id),
                }
              : {}),
          };
        }),
        actions: rowActions(
          () => setEditing({ kind: "eas", host, isNew: false, environmentId: checkOn }),
          () => void saveEas(host, true),
        ),
      });
    }
  }

  if (props.supportsSimlock && simlockEnabled) {
    const simlockHosts = new Map<string, SimlockDeviceHostConfig>();
    for (const environment of simlockEnvironments)
      for (const host of environment.hosts)
        if (!simlockHosts.has(host.id)) simlockHosts.set(host.id, host);
    for (const host of simlockHosts.values()) {
      const edit = () => setEditing({ kind: "simlock", host, isNew: false });
      rows.push({
        key: `simlock:${host.id}`,
        shared: true,
        title: host.label,
        kind: "Simlock",
        description: `${host.gatewayUrl.replace(/^https?:\/\//, "")} · ${simlockLeaseLimits(host, m)}`,
        environments: active.map((member) => {
          const held = (member.settings?.simlockDeviceHosts ?? []).find(
            (candidate) => candidate.id === host.id,
          );
          if (!held)
            return { environmentId: member.environmentId, label: member.label, added: false };
          return {
            environmentId: member.environmentId,
            label: member.label,
            added: true,
            platforms: hostPlatforms(member.state, host.id),
            // A blank token can still resolve to the machine's own, so the host's answer decides.
            status: hostStatus(member.state, host.id, m),
          };
        }),
        actions: rowActions(edit, () => removeSimlock(host)),
      });
    }
  }

  const addMenu = (
    <Menu>
      <MenuTrigger
        render={<Button size="sm" variant="outline" disabled={disabled || editing !== null} />}
      >
        <PlusIcon className="size-3.5" /> <T>Add source</T>
        <ChevronDownIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">
        <MenuItem
          onClick={() =>
            setEditing({
              kind: "ssh",
              host: { kind: "ssh", id: randomUUID(), label: "", target: "" },
              original: null,
            })
          }
        >
          <T>Machine over SSH</T>
        </MenuItem>
        {props.supportsEas ? (
          <MenuItem
            onClick={() =>
              primary &&
              setEditing({
                kind: "eas",
                host: newEasDeviceHost(randomUUID()),
                isNew: true,
                environmentId: primary.environmentId,
              })
            }
          >
            <T>Expo Simulators</T>
          </MenuItem>
        ) : null}
        {props.supportsSimlock && simlockEnabled ? (
          <MenuItem
            onClick={() =>
              setEditing({ kind: "simlock", host: newSimlockDeviceHost(randomUUID()), isNew: true })
            }
          >
            <T>Simlock pool (alpha)</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );

  return (
    <SettingsSection id="device-sources" title={gt`Device sources`} headerAction={addMenu}>
      {rows.map((row) => (
        <DeviceSourceRow key={row.key} row={row} />
      ))}
      {editing?.kind === "ssh" ? (
        <DeviceHostEditor
          key={editing.host.id}
          host={editing.host}
          isNew={editing.original === null}
          targets={targets}
          busy={busy}
          onSave={(host) => void saveSsh(host, false, editing.original ?? host, editing.only)}
          onClose={() => setEditing(null)}
        />
      ) : editing?.kind === "eas" ? (
        <EasDeviceHostEditor
          key={editing.host.id}
          environmentId={editing.environmentId}
          host={editing.host}
          isNew={editing.isNew}
          busy={busy}
          onSave={(host) => void saveEas(host, false, editing.isNew ? undefined : editing.host)}
          onClose={() => setEditing(null)}
        />
      ) : editing?.kind === "simlock" ? (
        <SimlockDeviceHostEditor
          key={editing.host.id}
          host={editing.host}
          isNew={editing.isNew}
          environments={simlockEnvironments}
          busy={busy}
          onSave={(host, tokens) => void saveSimlock(host, tokens)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </SettingsSection>
  );
}

const PLATFORMS = [
  { platform: "ios", label: "iOS", Icon: AppleIcon },
  { platform: "android", label: "Android", Icon: AndroidIcon },
] as const satisfies ReadonlyArray<{ platform: DevicePlatform; label: string; Icon: unknown }>;

/** The platforms a source offers: one icon each, solid where available, muted where not. */
function SourcePlatforms(props: { row: SourceRow }) {
  const added = props.row.environments.filter((environment) => environment.added);
  const known = added.filter((environment) => environment.platforms !== undefined);
  return PLATFORMS.filter(({ platform }) =>
    known.some((environment) =>
      environment.platforms?.some((candidate) => candidate.platform === platform),
    ),
  ).map((entry) => <PlatformIcon key={entry.platform} {...entry} row={props.row} known={known} />);
}

function PlatformIcon(props: {
  platform: DevicePlatform;
  label: string;
  Icon: (typeof PLATFORMS)[number]["Icon"];
  row: SourceRow;
  known: ReadonlyArray<SourceEnvironment>;
}) {
  const gt = useGT();
  const headingLabels = {
    Connected: gt`Connected`,
    Available: gt({ context: "device platform status" })`Available`,
    "Not available": gt`Not available`,
    "Not added": gt`Not added`,
  };
  const availability = (environment: SourceEnvironment) =>
    environment.platforms?.find((candidate) => candidate.platform === props.platform);
  const availableOn = props.known.filter((environment) => availability(environment)?.available);
  const several = props.row.environments.length > 1;
  const available = availableOn.length > 0;
  const partial = available && availableOn.length < props.known.length;
  // A shared source usually answers the same everywhere, so its answer is given once. Each
  // environment still signs in to it on its own, which is where they can differ.
  const sharedAnswer = props.known.map(availability).find(Boolean);
  const uniform = props.known.every(
    (environment) =>
      availability(environment)?.available === sharedAnswer?.available &&
      availability(environment)?.reason === sharedAnswer?.reason,
  );
  const unavailableOn = props.known.filter((environment) => !availability(environment)?.available);
  const connected = props.row.environments.filter((environment) => environment.added);
  const notAdded = props.row.environments.filter((environment) => !environment.added);
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={100}
        render={
          <button
            type="button"
            aria-label={
              available
                ? gt`${{ source: props.row.title }}: ${{ platform: props.label }} available`
                : gt`${{ source: props.row.title }}: ${{ platform: props.label }} not available`
            }
            className={cn(
              "relative grid size-6 shrink-0 place-items-center rounded-md outline-hidden hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              available ? "text-foreground" : "text-muted-foreground/45",
            )}
          />
        }
      >
        <props.Icon className={cn("size-3.5", props.platform === "ios" && "-translate-y-px")} />
        {partial ? (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-background"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" width="sm">
        <p className="text-sm font-medium">
          {available
            ? partial
              ? gt`${{ platform: props.label }} available on some`
              : gt`${{ platform: props.label }} available`
            : gt`${{ platform: props.label }} not available`}
        </p>
        {props.row.shared ? (
          <>
            {uniform && !available && sharedAnswer?.reason ? (
              <p className="mt-1 text-xs text-muted-foreground">{sharedAnswer.reason}</p>
            ) : null}
            {several ? (
              <dl className="mt-2 space-y-1.5 text-xs">
                {(
                  [
                    ...(uniform
                      ? ([["Connected", connected]] as const)
                      : ([
                          ["Available", availableOn],
                          ["Not available", unavailableOn],
                        ] as const)),
                    ["Not added", notAdded],
                  ] as const
                ).map(([heading, environments]) =>
                  environments.length > 0 ? (
                    <div key={heading}>
                      <dt className="text-muted-foreground">{headingLabels[heading]}</dt>
                      {environments.map((environment) => {
                        const reason =
                          heading === "Not available"
                            ? availability(environment)?.reason
                            : undefined;
                        return (
                          <dd key={environment.environmentId}>
                            <span className="block truncate">{environment.label}</span>
                            {reason ? (
                              <span className="block text-muted-foreground">{reason}</span>
                            ) : null}
                          </dd>
                        );
                      })}
                    </div>
                  ) : null,
                )}
              </dl>
            ) : null}
          </>
        ) : several ? (
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            {props.known.map((environment) => {
              const entry = availability(environment);
              return (
                <Fragment key={environment.environmentId}>
                  <dt className="text-muted-foreground">{environment.label}</dt>
                  <dd className={entry?.available ? "" : "text-muted-foreground"}>
                    {entry?.available
                      ? gt({ context: "device platform status" })`Available`
                      : (entry?.reason ?? gt`Not available`)}
                  </dd>
                </Fragment>
              );
            })}
          </dl>
        ) : !available ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {availability(props.known[0]!)?.reason ?? gt`Not set up on this machine.`}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

type SourceIssue = SourceEnvironment & { readonly status: SourceStatus };

function StatusDetails(props: { environment: SourceIssue; several: boolean }) {
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error: Error) => showAnchoredCopyErrorToast(copyButtonRef, error),
    timeout: ANCHORED_COPY_TOAST_TIMEOUT_MS,
  });
  const { environment } = props;
  const detail = environment.status.detail ?? "";
  return (
    <Popover>
      <PopoverTrigger render={<InlineButton />}>
        <T>Details</T>
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" width="lg" padding="compact">
        <div className="flex items-center justify-between gap-2">
          <p className="min-w-0 truncate text-xs font-medium">
            {props.several
              ? `${environment.label} · ${environment.status.label}`
              : environment.status.label}
          </p>
          <Button
            ref={copyButtonRef}
            size="xs"
            variant="ghost-muted"
            disabled={isCopied}
            onClick={() => copyToClipboard(detail)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
            {isCopied ? <T>Copied</T> : <T>Copy</T>}
          </Button>
        </div>
        <p className="mt-1.5 max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
          {detail}
        </p>
      </PopoverPopup>
    </Popover>
  );
}

function IssueStatus(props: { environment: SourceIssue; text: string }) {
  return (
    <span
      className={cn(
        "min-w-0 break-words",
        props.environment.status.tone === "error" ? "text-destructive" : "text-warning",
      )}
    >
      {props.text}
    </span>
  );
}

function IssueActions(props: { environment: SourceIssue; several: boolean }) {
  const { environment } = props;
  const action = environment.status.action;
  const showDetails =
    Boolean(environment.status.detail) && (props.several || environment.status.tone === "warning");
  if (!showDetails && !action) return null;
  return (
    <span className="flex shrink-0 items-center justify-end gap-2.5">
      {showDetails ? <StatusDetails environment={environment} several={props.several} /> : null}
      {action ? <InlineButton onClick={action.run}>{action.label}</InlineButton> : null}
    </span>
  );
}

function DeviceSourceRow(props: { row: SourceRow }) {
  const { row } = props;
  const several = row.environments.length > 1;
  const issues = row.environments.filter(
    (environment): environment is SourceIssue => environment.status !== undefined,
  );
  const problems = issues.filter((environment) => environment.status.tone !== "pending");
  const pending = issues.find((environment) => environment.status.tone === "pending");
  return (
    <div className="border-t border-border/60 px-3 py-3 first:border-t-0 sm:px-4">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <p className="truncate text-sm font-medium">{row.title}</p>
            {row.kind ? (
              <span className="shrink-0 rounded border border-border px-1 text-3xs uppercase tracking-wide text-muted-foreground">
                {row.kind}
              </span>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">{row.description}</p>
        </div>
        {pending ? (
          <span
            role="status"
            className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
          >
            <Spinner size="xs" />
            {pending.status.label}
          </span>
        ) : (
          <div className="flex shrink-0 items-center gap-0.5">
            <SourcePlatforms row={row} />
          </div>
        )}
        {row.actions ? <div className="flex shrink-0 items-center gap-1">{row.actions}</div> : null}
      </div>
      {problems.length === 0 ? null : several ? (
        <div role="status">
          <ul className="mt-2 grid grid-cols-[fit-content(40%)_minmax(min-content,1fr)_auto] gap-x-4 gap-y-1.5 text-xs">
            {problems.map((environment) => (
              <li
                key={environment.environmentId}
                className="col-span-3 grid grid-cols-subgrid items-center"
              >
                <span className="truncate text-foreground">{environment.label}</span>
                <IssueStatus environment={environment} text={environment.status.label} />
                <IssueActions environment={environment} several />
              </li>
            ))}
          </ul>
        </div>
      ) : (
        problems.map((environment) => (
          <p
            key={environment.environmentId}
            role="status"
            className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-xs"
          >
            <IssueStatus
              environment={environment}
              text={
                environment.status.tone === "error" && environment.status.detail
                  ? environment.status.detail
                  : environment.status.label
              }
            />
            <IssueActions environment={environment} several={false} />
          </p>
        ))
      )}
    </div>
  );
}
