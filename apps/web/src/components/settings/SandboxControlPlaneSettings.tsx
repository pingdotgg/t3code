import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SandboxProfileSetting } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { invalidateSandboxStatus, sandboxEnvironment } from "../../state/sandbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";

const EMPTY_STATUS_INPUT = {};

/**
 * An sbxctl control plane to manage sandboxes through, signed in with this S3 account, in place of
 * the `sbx` on this machine; and, once one is set, its profiles and the settings of them that are
 * the person's own (kept by the control plane, so they follow them everywhere).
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
            An sbxctl control plane (https://…) to manage sandboxes through, signed in with your S3
            account; they open through S3 Connect. Empty uses the sbx on this machine.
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
        <ControlPlaneProfiles environmentId={environmentId} />
      ) : null}
    </>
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
          {open ? <T>Hide settings</T> : <T>Your settings</T>}
        </Button>
      }
    >
      {open ? <ProfileSettingsList {...props} /> : null}
    </SettingsRow>
  );
}

function ProfileSettingsList(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
}) {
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
  const yours = settings.value.settings.filter((setting) => setting.changeable);
  return (
    <div className="space-y-1.5 py-2">
      <p className="text-xs text-muted-foreground">
        <T>
          The rest of this profile is the team&apos;s. These are yours, kept by the control plane
          for every device you use.
        </T>
      </p>
      {yours.map((setting) => (
        <ProfileSettingRow
          key={setting.setting}
          environmentId={props.environmentId}
          profile={props.profile}
          setting={setting}
        />
      ))}
    </div>
  );
}

function shown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function ProfileSettingRow(props: {
  readonly environmentId: EnvironmentId;
  readonly profile: string;
  readonly setting: SandboxProfileSetting;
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
  const isYours = props.setting.from === "yours";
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
      <span className="w-12 shrink-0 text-muted-foreground">{isYours ? gt`yours` : gt`team`}</span>
      {draft !== null && draft !== current ? (
        <Button size="xs" disabled={busy} onClick={() => void change(draft)}>
          <T>Save</T>
        </Button>
      ) : isYours ? (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void change(null)}>
          <T>Reset</T>
        </Button>
      ) : null}
    </div>
  );
}
