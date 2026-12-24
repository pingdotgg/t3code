import { useAtomValue } from "@effect/atom-react";
import { collectSandboxProviders } from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxProfileSetting, SandboxStatusResult } from "@t3tools/contracts/sandbox";
import {
  DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS,
  type SandboxConnectionRetentionDays,
} from "@t3tools/contracts/settings";
import {
  validateProfileName,
  validateSandboxProviderName,
} from "@t3tools/shared/sandbox/controlPlane";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, Var } from "gt-react";
import { useState } from "react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  invalidateSandboxStatus,
  sandboxEnvironment,
  syncControlPlaneS3ConnectAccount,
  useSandboxDefaultProfileOverride,
} from "../../state/sandbox";
import { DEV_SANDBOX_CONTROL_PLANE_URL } from "../../state/sandboxControlPlane";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveEffectiveDefaultProfile } from "../BranchToolbarSandboxSelector.logic";
import { SandboxMark, SandboxProviderLabel, useSandboxMarks } from "../sandbox/SandboxMark";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";

const EMPTY_STATUS_INPUT = {};
const EMPTY_TEAM_INPUT = {};

/**
 * An sbxctl control plane to manage sandboxes through, in place of the `sbx` on this machine,
 * signed in to at the issuer it names; and, once signed in, its profiles and the settings of them
 * that are the person's own (kept by the control plane, so they follow them everywhere).
 */
export function SandboxControlPlaneSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const saved = useClientSettings((settings) => settings.sandboxControlPlaneUrl);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const effective = (saved.trim() || DEV_SANDBOX_CONTROL_PLANE_URL).replace(/\/+$/, "");
  const save = async () => {
    if (draft === null) return;
    const next = draft.trim().replace(/\/+$/, "");
    setDraft(null);
    if (next === saved) return;
    await updateClientSettings({ sandboxControlPlaneUrl: next, sandboxDefaultProfile: "" });
    if (environmentId !== null) invalidateSandboxStatus(environmentId, true);
  };
  return (
    <>
      <SandboxConnectionRetentionRow />
      <SettingsRow
        title={gt`Control plane`}
        description={
          <T>
            An sbxctl control plane (https://…) to manage sandboxes through; they open through S3
            Connect. Empty uses the sbx on this machine.
          </T>
        }
        control={
          <Input
            className="w-72"
            value={value}
            placeholder={DEV_SANDBOX_CONTROL_PLANE_URL || "https://sbx.example.com"}
            spellCheck={false}
            aria-label={gt`Control plane address`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => void save()}
            onKeyDown={(event) => {
              if (event.key === "Enter") void save();
            }}
          />
        }
      />
      {effective && environmentId !== null ? (
        <ControlPlaneAccount environmentId={environmentId} url={effective} />
      ) : environmentId !== null ? (
        <LocalSandboxDefaultProfile environmentId={environmentId} />
      ) : null}
    </>
  );
}

const RETENTION_DAY_CHOICES = [1, 3, 7, 14, 30] as const;
const RETENTION_OFF = "off";

function retentionLabel(gt: ReturnType<typeof useGT>, count: number) {
  return gt`${plural(
    { count },
    {
      one: part`Older than ${{ count }} day`,
      other: part`Older than ${{ count }} days`,
    },
  )}`;
}

/**
 * How old a sandbox connection may get before it is removed: this device's saved connections,
 * and the links this app's own server keeps to sandboxes.
 */
function SandboxConnectionRetentionRow() {
  const gt = useGT();
  const retentionDays = useClientSettings((settings) => settings.sandboxConnectionRetentionDays);
  const primaryAvailable = usePrimarySettingsAvailable();
  const updatePrimarySettings = useUpdatePrimarySettings();
  const choices: ReadonlyArray<number> =
    retentionDays === null ||
    (RETENTION_DAY_CHOICES as ReadonlyArray<number>).includes(retentionDays)
      ? RETENTION_DAY_CHOICES
      : [...RETENTION_DAY_CHOICES, retentionDays].sort((a, b) => a - b);
  const set = (next: SandboxConnectionRetentionDays) => {
    void updateClientSettings({ sandboxConnectionRetentionDays: next });
    if (primaryAvailable) updatePrimarySettings({ sandboxLinkRetentionDays: next });
  };
  return (
    <SettingsRow
      id="sandbox-connection-retention"
      title={gt`Remove old sandbox connections`}
      description={
        <T>
          Removes saved sandbox connections, and this server&apos;s links to sandboxes, that have
          not been used for this long. Pinned and connected ones stay.
        </T>
      }
      resetAction={
        retentionDays !== DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS ? (
          <SettingResetButton
            ariaLabel={gt`Reset old sandbox connection removal to default`}
            onClick={() => set(DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS)}
          />
        ) : null
      }
      control={
        <Select
          value={retentionDays === null ? RETENTION_OFF : String(retentionDays)}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            set(next === RETENTION_OFF ? null : Number(next));
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Remove old sandbox connections`}>
            <SelectValue>
              {retentionDays === null ? gt`Never` : retentionLabel(gt, retentionDays)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((days) => (
              <SelectItem key={days} value={String(days)}>
                {retentionLabel(gt, days)}
              </SelectItem>
            ))}
            <SelectItem value={RETENTION_OFF}>{gt`Never`}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

function LocalSandboxDefaultProfile({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const status = useAtomValue(
    sandboxEnvironment.status({ environmentId, input: EMPTY_STATUS_INPUT }),
  );
  if (!AsyncResult.isSuccess(status) || !status.value.available || status.value.error) {
    return null;
  }
  const healthyProfiles = status.value.profiles.filter((profile) => !profile.error);
  if (healthyProfiles.length === 0) return null;
  return <SandboxDefaultProfileRow result={status.value} mode="local" />;
}

function SandboxDefaultProfileRow({
  result,
  mode,
}: {
  readonly result: SandboxStatusResult;
  readonly mode: "control_plane" | "local";
}) {
  const gt = useGT();
  const defaultProfileOverride = useSandboxDefaultProfileOverride();
  const healthyProfiles = result.profiles.filter((profile) => !profile.error);
  const resetSentinel = mode === "control_plane" ? "__control_plane__" : "__local_sbx__";
  const hasHealthyOverride =
    defaultProfileOverride !== null &&
    healthyProfiles.some((profile) => profile.name === defaultProfileOverride);
  const selectedDefaultValue = hasHealthyOverride ? defaultProfileOverride : resetSentinel;
  const fallbackLabel =
    mode === "control_plane"
      ? result.defaultProfile
        ? gt`Control plane default (${{ profile: result.defaultProfile }})`
        : gt`Control plane default`
      : result.defaultProfile
        ? gt`Local sbx default (${{ profile: result.defaultProfile }})`
        : gt`Local sbx default`;

  return (
    <SettingsRow
      id="sandbox-default-profile"
      title={gt`Default profile`}
      description={
        mode === "control_plane" ? (
          <T>
            Default profile used on this device when creating sandboxes through this control plane.
          </T>
        ) : (
          <T>Default profile used on this device when creating sandboxes with local sbx.</T>
        )
      }
      resetAction={
        defaultProfileOverride !== null ? (
          <SettingResetButton
            ariaLabel={
              mode === "control_plane"
                ? gt`Reset default sandbox profile to control plane default`
                : gt`Reset default sandbox profile to local sbx default`
            }
            onClick={() => void updateClientSettings({ sandboxDefaultProfile: "" })}
          />
        ) : null
      }
      control={
        <Select
          value={selectedDefaultValue}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            void updateClientSettings({
              sandboxDefaultProfile: next === resetSentinel ? "" : next,
            });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Default sandbox profile`}>
            <SelectValue>
              {selectedDefaultValue === resetSentinel ? fallbackLabel : selectedDefaultValue}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={resetSentinel}>{fallbackLabel}</SelectItem>
            {healthyProfiles.map((profile) => (
              <SelectItem key={profile.name} value={profile.name}>
                {profile.provider ? `${profile.name} (${profile.provider})` : profile.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** Whether this server is signed in to the control plane; its profiles once it is. */
function ControlPlaneAccount(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
}) {
  const state = useAtomValue(
    sandboxEnvironment.controlPlaneSignInState({
      environmentId: props.environmentId,
      input: { url: props.url },
    }),
  );
  const signOut = useAtomCommand(sandboxEnvironment.signOutOfControlPlane, {
    reportFailure: true,
  });
  if (!AsyncResult.isSuccess(state)) {
    return (
      <SettingsRow
        title={<T>Account</T>}
        description={
          AsyncResult.isFailure(state) ? (
            describe(Option.getOrUndefined(AsyncResult.error(state)))
          ) : (
            <T>Asking the control plane…</T>
          )
        }
      />
    );
  }
  if (!state.value.signedIn) {
    return (
      <SettingsRow
        title={<T>Account</T>}
        description={<T>Sign in at the control plane&apos;s sign-in page to use its profiles.</T>}
        control={<ControlPlaneSignInButton environmentId={props.environmentId} url={props.url} />}
      />
    );
  }
  const who = state.value.email ?? state.value.person ?? "";
  return (
    <>
      <SettingsRow
        title={<T>Account</T>}
        description={
          <T>
            Signed in as <Var>{who}</Var>
          </T>
        }
        control={
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void signOut({ environmentId: props.environmentId, input: { url: props.url } })
            }
          >
            <T>Sign out</T>
          </Button>
        }
      />
      <ControlPlaneProfiles environmentId={props.environmentId} />
      <ControlPlaneTeam environmentId={props.environmentId} />
    </>
  );
}

/**
 * Signs this server in to the control plane: opens the issuer's page with the code in it, shows
 * the code to check against, and waits until it is approved there.
 */
export function ControlPlaneSignInButton(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
}) {
  const start = useAtomCommand(sandboxEnvironment.startControlPlaneSignIn, { reportFailure: true });
  const finish = useAtomCommand(sandboxEnvironment.finishControlPlaneSignIn, {
    reportFailure: true,
  });
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const signIn = async () => {
    setBusy(true);
    const begun = await start({ environmentId: props.environmentId, input: { url: props.url } });
    if (AsyncResult.isSuccess(begun)) {
      setCode(begun.value.userCode);
      await readLocalApi()
        ?.shell.openExternal(begun.value.verificationUri)
        .catch(() => undefined);
      const done = await finish({
        environmentId: props.environmentId,
        input: { url: props.url },
      });
      if (AsyncResult.isSuccess(done)) void syncControlPlaneS3ConnectAccount();
    }
    setCode(null);
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-2">
      {code ? (
        <span className="text-xs text-muted-foreground">
          <T>
            Code{" "}
            <code className="font-mono text-foreground">
              <Var>{code}</Var>
            </code>
          </T>
        </span>
      ) : null}
      <Button size="xs" disabled={busy} onClick={() => void signIn()}>
        {busy ? <T>Waiting for sign-in…</T> : <T>Sign in</T>}
      </Button>
    </div>
  );
}

function ControlPlaneProfiles({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = useAtomValue(
    sandboxEnvironment.status({ environmentId, input: EMPTY_STATUS_INPUT }),
  );
  const defaultProfileOverride = useSandboxDefaultProfileOverride();
  const createProfile = useAtomCommand(sandboxEnvironment.createProfile, { reportFailure: true });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [provider, setProvider] = useState<string>("__default__");
  const [customProvider, setCustomProvider] = useState("");
  const [like, setLike] = useState<string>("__none__");
  const [creating, setCreating] = useState(false);

  if (!AsyncResult.isSuccess(status)) {
    return (
      <SettingsRow
        title={<T>Profiles</T>}
        description={
          AsyncResult.isFailure(status) ? (
            describe(Option.getOrUndefined(AsyncResult.error(status)))
          ) : (
            <T>Asking the control plane…</T>
          )
        }
      />
    );
  }
  const result = status.value;
  if (result.error) return <SettingsRow title={<T>Profiles</T>} description={result.error} />;

  const healthyProfiles = result.profiles.filter((profile) => !profile.error);
  const effectiveDefaultProfile = resolveEffectiveDefaultProfile(
    result.profiles,
    result.defaultProfile,
    defaultProfileOverride,
  );

  const discoveredProviders = collectSandboxProviders(result);
  const usingCustomProvider = discoveredProviders.length === 0 || provider === "__custom__";
  const rawProvider = usingCustomProvider
    ? customProvider
    : provider === "__default__"
      ? ""
      : provider;
  const trimmedProvider = rawProvider.trim();
  const validatedProvider = trimmedProvider ? validateSandboxProviderName(trimmedProvider) : null;
  const providerError = trimmedProvider.length > 0 && validatedProvider === null;

  const validName = validateProfileName(name);
  const canCreate = Boolean(validName) && !providerError && !creating;
  const handleCreate = async () => {
    if (!validName || providerError || creating) return;
    setCreating(true);
    const created = await createProfile({
      environmentId,
      input: {
        name: validName,
        ...(validatedProvider ? { provider: validatedProvider } : {}),
        ...(repo.trim() ? { repo: repo.trim() } : {}),
        ...(like !== "__none__" ? { like } : {}),
      },
    });
    setCreating(false);
    if (AsyncResult.isSuccess(created)) {
      setName("");
      setRepo("");
      setProvider("__default__");
      setCustomProvider("");
      setLike("__none__");
      setAdding(false);
    }
  };

  return (
    <>
      <SettingsRow
        title={<T>Profiles</T>}
        description={
          result.profiles.length === 0 ? (
            <T>No profiles yet. Create one on the control plane for everyone who signs in.</T>
          ) : (
            <T>Profiles served by this control plane. New profiles are kept on it for everyone.</T>
          )
        }
        control={
          <Button size="xs" variant="outline" onClick={() => setAdding((was) => !was)}>
            {adding ? <T>Cancel</T> : <T>New profile</T>}
          </Button>
        }
      >
        {adding ? (
          <div className="space-y-2 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="w-40"
                value={name}
                disabled={creating}
                placeholder={gt`Profile name`}
                spellCheck={false}
                aria-label={gt`Profile name`}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleCreate();
                }}
              />
              <Input
                className="min-w-44 flex-1"
                value={repo}
                disabled={creating}
                placeholder={gt`Repo (optional, e.g. owner/repo)`}
                spellCheck={false}
                aria-label={gt`Default repository`}
                onChange={(event) => setRepo(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleCreate();
                }}
              />
              {discoveredProviders.length > 0 ? (
                <Select
                  value={provider}
                  onValueChange={(next) => {
                    if (typeof next === "string") setProvider(next);
                  }}
                >
                  <SelectTrigger size="xs" aria-label={gt`Provider`}>
                    <SelectValue>
                      {provider === "__default__"
                        ? gt`Default provider`
                        : provider === "__custom__"
                          ? gt`Other…`
                          : provider}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup matchTriggerWidth>
                    <SelectItem value="__default__">
                      <T>Default provider</T>
                    </SelectItem>
                    {discoveredProviders.map((candidate) => (
                      <SelectItem key={candidate.name} value={candidate.name}>
                        {candidate.description !== candidate.name ? (
                          <span className="flex items-center justify-between gap-2">
                            <span>{candidate.name}</span>
                            <span className="text-2xs text-muted-foreground">
                              {candidate.description}
                            </span>
                          </span>
                        ) : (
                          candidate.name
                        )}
                      </SelectItem>
                    ))}
                    <SelectItem value="__custom__">
                      <T>Other…</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              ) : null}
              {usingCustomProvider ? (
                <Input
                  className="w-40"
                  value={customProvider}
                  disabled={creating}
                  placeholder={gt`Provider (optional)`}
                  spellCheck={false}
                  aria-label={gt`Provider`}
                  aria-invalid={providerError ? true : undefined}
                  onChange={(event) => setCustomProvider(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreate();
                  }}
                />
              ) : null}
              {result.profiles.length > 0 ? (
                <Select
                  value={like}
                  onValueChange={(next) => {
                    if (typeof next === "string") setLike(next);
                  }}
                >
                  <SelectTrigger size="xs" aria-label={gt`Copy settings from`}>
                    <SelectValue>{like === "__none__" ? gt`From defaults` : like}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup matchTriggerWidth>
                    <SelectItem value="__none__">
                      <T>From defaults</T>
                    </SelectItem>
                    {result.profiles.map((candidate) => (
                      <SelectItem key={candidate.name} value={candidate.name}>
                        {candidate.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <Button size="xs" disabled={!canCreate} onClick={() => void handleCreate()}>
                {creating ? <T>Creating…</T> : <T>Create</T>}
              </Button>
            </div>
            {providerError ? (
              <p className="text-xs text-destructive-foreground">
                <T>
                  Provider names start with a lowercase letter and use lowercase letters, digits,
                  dots, underscores, or dashes (max 64 characters).
                </T>
              </p>
            ) : null}
            {name.trim().length > 0 && !validName ? (
              <p className="text-xs text-destructive-foreground">
                <T>
                  Use lowercase letters, digits, and dashes, starting with a letter (max 20
                  characters).
                </T>
              </p>
            ) : null}
          </div>
        ) : null}
      </SettingsRow>
      {healthyProfiles.length > 0 ? (
        <SandboxDefaultProfileRow result={result} mode="control_plane" />
      ) : null}
      {result.profiles.map((profile) => (
        <ProfileSettings
          key={profile.name}
          environmentId={environmentId}
          profile={profile.name}
          isDefault={profile.name === effectiveDefaultProfile}
          canSetDefault={!profile.error && profile.name !== effectiveDefaultProfile}
          provider={profile.provider}
          onSetDefault={() => void updateClientSettings({ sandboxDefaultProfile: profile.name })}
        />
      ))}
    </>
  );
}

function ControlPlaneTeam({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const teamQuery = useAtomValue(
    sandboxEnvironment.team({ environmentId, input: EMPTY_TEAM_INPUT }),
  );
  const addMember = useAtomCommand(sandboxEnvironment.addTeamMember, { reportFailure: true });
  const removeMember = useAtomCommand(sandboxEnvironment.removeTeamMember, {
    reportFailure: true,
  });
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [sandboxName, setSandboxName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Older control planes have no `team ls`: hide quietly when unsupported.
  if (!AsyncResult.isSuccess(teamQuery)) return null;
  const team = teamQuery.value;

  const handleAdd = async () => {
    const trimmed = email.trim();
    if (!trimmed || busyKey !== null) return;
    setBusyKey("add");
    const added = await addMember({
      environmentId,
      input: {
        email: trimmed,
        admin: isAdmin,
        ...(sandboxName.trim() ? { name: sandboxName.trim() } : {}),
      },
    });
    setBusyKey(null);
    if (AsyncResult.isSuccess(added)) {
      setEmail("");
      setSandboxName("");
      setIsAdmin(false);
    }
  };

  const handleToggleAdmin = async (memberEmail: string, nextAdmin: boolean) => {
    if (busyKey !== null) return;
    setBusyKey(`admin:${memberEmail}`);
    await addMember({ environmentId, input: { email: memberEmail, admin: nextAdmin } });
    setBusyKey(null);
  };

  const handleRemove = async (memberEmail: string) => {
    if (busyKey !== null) return;
    setBusyKey(`rm:${memberEmail}`);
    await removeMember({ environmentId, input: { email: memberEmail } });
    setBusyKey(null);
  };

  return (
    <SettingsRow
      title={<T>Team</T>}
      description={
        team.allowDomain ? (
          <T>
            Who may sign in to this control plane (plus everyone at <Var>{team.allowDomain}</Var>).
          </T>
        ) : (
          <T>Who may sign in to this control plane.</T>
        )
      }
      control={
        <Button size="xs" variant="outline" onClick={() => setOpen((was) => !was)}>
          {open ? (
            <T>Hide team</T>
          ) : (
            <T>
              Manage (<Var>{team.members.length}</Var>)
            </T>
          )}
        </Button>
      }
    >
      {open ? (
        <div className="space-y-3 py-2">
          <div className="space-y-1.5">
            {team.members.map((member) => {
              const editable = team.admin && member.from === "control plane";
              const isSelf = member.name !== null && member.name === team.you;
              return (
                <div key={member.email} className="flex items-center gap-2 text-xs">
                  <div className="min-w-0 flex-1 truncate">
                    <span className="font-medium text-foreground">{member.email}</span>
                    {member.name ? (
                      <span className="ml-1.5 font-mono text-muted-foreground">{member.name}</span>
                    ) : null}
                  </div>
                  {member.admin ? (
                    <Badge size="sm" variant="secondary">
                      <T>admin</T>
                    </Badge>
                  ) : null}
                  <span className="w-24 shrink-0 text-right text-muted-foreground">
                    {member.from === "config file" ? gt`config file` : gt`control plane`}
                  </span>
                  {editable ? (
                    <>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busyKey !== null || (member.admin && isSelf)}
                        onClick={() => void handleToggleAdmin(member.email, !member.admin)}
                      >
                        {member.admin ? <T>Remove admin</T> : <T>Make admin</T>}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busyKey !== null || isSelf}
                        onClick={() => void handleRemove(member.email)}
                      >
                        <T>Remove</T>
                      </Button>
                    </>
                  ) : null}
                </div>
              );
            })}
            {team.programs.map((program) => (
              <div
                key={`${program.name}-${program.issuer}`}
                className="flex items-center gap-2 text-xs text-muted-foreground"
              >
                <span className="font-mono">{program.name}</span>
                <span className="truncate">{program.issuer}</span>
                <Badge size="sm" variant="outline">
                  <T>program</T>
                </Badge>
              </div>
            ))}
          </div>
          {team.admin ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
              <Input
                className="min-w-48 flex-1"
                value={email}
                disabled={busyKey !== null}
                placeholder={gt`Email address`}
                spellCheck={false}
                aria-label={gt`Team member email`}
                onChange={(event) => setEmail(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleAdd();
                }}
              />
              <Input
                className="w-36"
                value={sandboxName}
                disabled={busyKey !== null}
                placeholder={gt`Name (optional)`}
                spellCheck={false}
                aria-label={gt`Sandbox username`}
                onChange={(event) => setSandboxName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void handleAdd();
                }}
              />
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Checkbox
                  checked={isAdmin}
                  disabled={busyKey !== null}
                  onCheckedChange={(checked) => setIsAdmin(checked === true)}
                />
                <T>Admin</T>
              </label>
              <Button
                size="xs"
                disabled={!email.trim() || busyKey !== null}
                onClick={() => void handleAdd()}
              >
                {busyKey === "add" ? <T>Adding…</T> : <T>Add</T>}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function describe(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message)
    : String(error);
}

function ProfileSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
  readonly isDefault: boolean;
  readonly canSetDefault: boolean;
  readonly provider: string;
  readonly onSetDefault: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsRow
      title={
        <span>
          {props.profile}
          {props.isDefault ? (
            <span className="text-muted-foreground">
              {" "}
              <T>(default)</T>
            </span>
          ) : null}
        </span>
      }
      description={
        props.provider ? <SandboxProviderLabel description={props.provider} /> : undefined
      }
      control={
        <div className="flex items-center gap-1.5">
          {props.canSetDefault ? (
            <Button size="xs" variant="ghost" onClick={props.onSetDefault}>
              <T>Set as default</T>
            </Button>
          ) : null}
          <Button size="xs" variant="outline" onClick={() => setOpen((was) => !was)}>
            {open ? <T>Hide settings</T> : <T>Settings</T>}
          </Button>
        </div>
      }
    >
      {open ? <ProfileSettingsList {...props} onRemoved={() => setOpen(false)} /> : null}
    </SettingsRow>
  );
}

/** Where a change to a setting is kept: the control plane says, or (older ones) it is the person's. */
function scopeOf(setting: SandboxProfileSetting): "yours" | "team" | null {
  if (setting.scope === "yours" || setting.scope === "team") return setting.scope;
  if (!setting.changeable) return null;
  return setting.scope === null ? "team" : "yours";
}

/** A value kept on the control plane (team override or control-plane-created profile), which can be reset. */
function isTeamKept(setting: SandboxProfileSetting): boolean {
  return setting.from.startsWith("team (") || setting.from.startsWith("profile (");
}

function ProfileSettingsList(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
  readonly onRemoved: () => void;
}) {
  const gt = useGT();
  const marks = useSandboxMarks();
  const [teamQuery, setTeamQuery] = useState("");
  const [removing, setRemoving] = useState(false);
  const removeProfile = useAtomCommand(sandboxEnvironment.removeProfile, { reportFailure: true });
  const settings = useAtomValue(
    sandboxEnvironment.profileSettings({
      environmentId: props.environmentId,
      input: { profile: props.profile },
    }),
  );
  if (!AsyncResult.isSuccess(settings)) {
    return (
      <p className="px-1 py-2 text-xs text-muted-foreground">
        {AsyncResult.isFailure(settings) ? (
          describe(Option.getOrUndefined(AsyncResult.error(settings)))
        ) : (
          <T>Asking the control plane…</T>
        )}
      </p>
    );
  }
  const all = settings.value.settings;
  const stored = settings.value.stored === true;
  const isAdmin = settings.value.admin === true;
  const yours = all.filter((setting) => scopeOf(setting) === "yours");
  const team = all.filter((setting) => scopeOf(setting) === "team");
  const query = teamQuery.trim().toLowerCase();
  // Settings changed on the control plane first, then the rest; a search narrows them.
  const teamShown = team
    .filter((setting) => !query || setting.setting.toLowerCase().includes(query))
    .toSorted((a, b) => Number(isTeamKept(b)) - Number(isTeamKept(a)));
  const history = settings.value.history ?? [];

  const handleRemoveProfile = async () => {
    if (removing) return;
    const confirmed =
      (await readLocalApi()?.dialogs.confirm(
        gt`Remove profile "${{ profile: props.profile }}" from the control plane? It must have no sandboxes left.`,
        { variant: "destructive" },
      )) ?? true;
    if (!confirmed) return;
    setRemoving(true);
    const removed = await removeProfile({
      environmentId: props.environmentId,
      input: { name: props.profile },
    });
    setRemoving(false);
    if (AsyncResult.isSuccess(removed)) {
      if (getClientSettings().sandboxDefaultProfile.trim() === props.profile) {
        void updateClientSettings({ sandboxDefaultProfile: "" });
      }
      props.onRemoved();
    }
  };

  return (
    <div className="space-y-3 py-2">
      <div className="space-y-1.5">
        <p className="text-xs font-medium">
          <T>Yours</T>
        </p>
        <p className="text-xs text-muted-foreground">
          <T>Kept by the control plane for you alone, on every device you use.</T>
        </p>
        {yours.map((setting) => (
          <ProfileSettingRow
            key={setting.setting}
            environmentId={props.environmentId}
            profile={props.profile}
            setting={setting}
            marks={marks}
            scope="yours"
            stored={stored}
          />
        ))}
      </div>
      {team.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <p className="flex-1 text-xs font-medium">
              {stored ? (
                isAdmin ? (
                  <T>Profile (you are an admin)</T>
                ) : (
                  <T>Profile</T>
                )
              ) : (
                <T>Team (you are an admin)</T>
              )}
            </p>
            <Input
              className="w-48"
              value={teamQuery}
              placeholder={gt`Filter…`}
              spellCheck={false}
              aria-label={gt`Filter team settings`}
              onChange={(event) => setTeamQuery(event.target.value)}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {stored ? (
              <T>
                A change here updates this profile for everyone, from their next sandbox on. Reset
                restores the control plane&apos;s defaults.
              </T>
            ) : (
              <T>
                A change here applies to everyone who uses this profile, from their next sandbox on.
                Reset puts back what the profile&apos;s config file says.
              </T>
            )}
          </p>
          {teamShown.map((setting) => (
            <ProfileSettingRow
              key={setting.setting}
              environmentId={props.environmentId}
              profile={props.profile}
              setting={setting}
              marks={marks}
              scope="team"
              stored={stored}
            />
          ))}
        </div>
      ) : null}
      {history.length > 0 ? (
        <div className="space-y-1">
          <p className="text-xs font-medium">
            <T>Recent team changes</T>
          </p>
          {history.slice(0, 10).map((change) => (
            <p
              key={`${change.at}-${change.setting}`}
              className="font-mono text-2xs text-muted-foreground"
            >
              {`${change.at.slice(0, 16).replace("T", " ")}  ${change.person}  ${change.setting}: ${shownOrUnset(change.before)} → ${shownOrUnset(change.after)}`}
            </p>
          ))}
        </div>
      ) : null}
      {stored && team.length > 0 ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
          <p className="text-xs text-muted-foreground">
            <T>Created on this control plane. Remove once it has no sandboxes.</T>
          </p>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={removing}
            onClick={() => void handleRemoveProfile()}
          >
            {removing ? <T>Removing…</T> : <T>Remove profile</T>}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function shown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function shownOrUnset(value: unknown): string {
  return value === null || value === undefined ? "(unset)" : shown(value);
}

function ProfileSettingRow(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
  readonly setting: SandboxProfileSetting;
  readonly marks: ReturnType<typeof useSandboxMarks>;
  readonly scope: "yours" | "team";
  readonly stored: boolean;
}) {
  const gt = useGT();
  const setSetting = useAtomCommand(sandboxEnvironment.setProfileSetting, { reportFailure: true });
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = shown(props.setting.value);
  const change = async (value: string | null) => {
    setBusy(true);
    await setSetting({
      environmentId: props.environmentId,
      input: { profile: props.profile, setting: props.setting.setting, value },
    });
    setBusy(false);
    setDraft(null);
  };
  // What can be taken back out: a value of the person's own, or one kept on the control plane.
  const resettable =
    props.scope === "yours" ? props.setting.from === "yours" : isTeamKept(props.setting);
  const label =
    props.scope === "yours"
      ? props.setting.from === "yours"
        ? gt`yours`
        : gt`default`
      : isTeamKept(props.setting)
        ? props.stored
          ? gt`profile`
          : gt`changed`
        : props.stored
          ? gt`default`
          : gt`file`;
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="flex w-56 shrink-0 items-center gap-2">
        <SandboxMark mark={props.marks.get(props.setting.setting.split(".")[0] ?? "")} />
        <code className="truncate">{props.setting.setting}</code>
      </span>
      <Input
        className="flex-1"
        value={draft ?? current}
        disabled={busy}
        spellCheck={false}
        aria-label={props.setting.setting}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && draft !== null && draft !== current) void change(draft);
        }}
      />
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      {draft !== null && draft !== current ? (
        <Button size="xs" disabled={busy} onClick={() => void change(draft)}>
          {props.scope === "team" ? <T>Save for everyone</T> : <T>Save</T>}
        </Button>
      ) : resettable ? (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void change(null)}>
          <T>Reset</T>
        </Button>
      ) : null}
    </div>
  );
}
