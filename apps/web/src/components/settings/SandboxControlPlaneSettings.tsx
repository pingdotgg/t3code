import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SandboxProfileSetting } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  invalidateSandboxStatus,
  sandboxEnvironment,
  syncControlPlaneS3ConnectAccount,
} from "../../state/sandbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";

const EMPTY_STATUS_INPUT = {};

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
  const save = async () => {
    if (draft === null) return;
    const next = draft.trim().replace(/\/+$/, "");
    setDraft(null);
    if (next === saved) return;
    await updateClientSettings({ sandboxControlPlaneUrl: next });
    if (environmentId !== null) invalidateSandboxStatus(environmentId, true);
  };
  return (
    <>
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
            placeholder="https://sbx.example.com"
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
      {saved && environmentId !== null ? (
        <ControlPlaneAccount environmentId={environmentId} url={saved} />
      ) : null}
    </>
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
  const status = useAtomValue(
    sandboxEnvironment.status({ environmentId, input: EMPTY_STATUS_INPUT }),
  );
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
  return (
    <>
      {result.profiles.map((profile) => (
        <ProfileSettings
          key={profile.name}
          environmentId={environmentId}
          profile={profile.name}
          isDefault={profile.isDefault}
          provider={profile.provider}
        />
      ))}
    </>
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
  readonly provider: string;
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
      description={props.provider}
      control={
        <Button size="xs" variant="outline" onClick={() => setOpen((was) => !was)}>
          {open ? <T>Hide settings</T> : <T>Settings</T>}
        </Button>
      }
    >
      {open ? <ProfileSettingsList {...props} /> : null}
    </SettingsRow>
  );
}

/** Where a change to a setting is kept: the control plane says, or (older ones) it is the person's. */
function scopeOf(setting: SandboxProfileSetting): "yours" | "team" | null {
  if (setting.scope !== undefined) return setting.scope;
  return setting.changeable ? "yours" : null;
}

/** A value the team set on the control plane (not the file's), which an admin can take back out. */
function isTeamKept(setting: SandboxProfileSetting): boolean {
  return setting.from.startsWith("team (");
}

function ProfileSettingsList(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
}) {
  const gt = useGT();
  const [teamQuery, setTeamQuery] = useState("");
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
  const yours = all.filter((setting) => scopeOf(setting) === "yours");
  const team = all.filter((setting) => scopeOf(setting) === "team");
  const query = teamQuery.trim().toLowerCase();
  // The team's that were changed here first, then the rest; a search narrows them.
  const teamShown = team
    .filter((setting) => !query || setting.setting.toLowerCase().includes(query))
    .toSorted((a, b) => Number(isTeamKept(b)) - Number(isTeamKept(a)));
  const history = settings.value.history ?? [];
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
            scope="yours"
          />
        ))}
      </div>
      {team.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <p className="flex-1 text-xs font-medium">
              <T>Team (you are an admin)</T>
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
            <T>
              A change here applies to everyone who uses this profile, from their next sandbox on.
              Reset puts back what the profile&apos;s config file says.
            </T>
          </p>
          {teamShown.map((setting) => (
            <ProfileSettingRow
              key={setting.setting}
              environmentId={props.environmentId}
              profile={props.profile}
              setting={setting}
              scope="team"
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
  readonly scope: "yours" | "team";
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
  // What can be taken back out: a value of the person's own, or one the team set here.
  const resettable =
    props.scope === "yours" ? props.setting.from === "yours" : isTeamKept(props.setting);
  const label =
    props.scope === "yours"
      ? props.setting.from === "yours"
        ? gt`yours`
        : gt`default`
      : isTeamKept(props.setting)
        ? gt`changed`
        : gt`file`;
  return (
    <div className="flex items-center gap-2 text-xs">
      <code className="w-56 shrink-0 truncate">{props.setting.setting}</code>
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
