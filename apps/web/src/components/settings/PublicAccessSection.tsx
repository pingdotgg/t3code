import {
  AuthAccessWriteScope,
  type EnvironmentId,
  type PublicAccessTunnelProvider,
} from "@t3tools/contracts";
import {
  PUBLIC_ACCESS_FUNNEL_PORTS,
  PUBLIC_ACCESS_PROVIDERS,
  type PublicAccessDraft,
  type PublicAccessMode,
  publicAccessDraftFromSettings,
  publicAccessDraftsEqual,
  publicAccessProviderInfo,
  publicAccessTunnelIsEphemeral,
  resolvePublicAccessDraft,
} from "@t3tools/client-runtime/state/public-access";
import { ExternalLinkIcon } from "lucide-react";
import { useState } from "react";
import { T, useGT } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import { usePublicAccess, usePublicAccessSettings } from "../../state/publicAccess";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function useProviderLabel() {
  const gt = useGT();
  return (provider: PublicAccessTunnelProvider) => {
    switch (provider) {
      case "tailscale-funnel":
        return gt`Tailscale Funnel`;
      case "zrok":
        return gt`zrok`;
      case "ngrok":
        return gt`ngrok`;
      case "cloudflared":
        return gt`cloudflared`;
    }
  };
}

/** Settings → Sharing & access: the one public address pairing links and webhooks use. */
export function PublicAccessSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const providerLabel = useProviderLabel();
  const status = usePublicAccess(environmentId);
  const saved = usePublicAccessSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [edited, setEdited] = useState<PublicAccessDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard<string>();

  const savedDraft = publicAccessDraftFromSettings(saved);
  const draft = edited ?? savedDraft;
  const refusedReason =
    status.refusedBy === undefined
      ? undefined
      : gt`${{ organization: status.refusedBy }}'s policy does not allow public access.`;
  const refused = refusedReason !== undefined;
  // Clearing stays possible under a refusing policy, so a stale URL or tunnel can be switched off.
  const savedOff = savedDraft.mode === "off";
  const locked = !canWrite || saving;
  const disabled = locked || refused;
  const resolved = resolvePublicAccessDraft(draft);
  const dirty = edited !== null && !publicAccessDraftsEqual(draft, savedDraft);
  const info = publicAccessProviderInfo(draft.provider);
  const edit = (patch: Partial<PublicAccessDraft>) => setEdited({ ...draft, ...patch });

  const save = () => {
    if (!resolved.ok) return;
    setSaving(true);
    void updateSettings(
      { publicAccess: resolved.settings },
      {
        onSaved: () => {
          setSaving(false);
          setEdited(null);
        },
        onFailed: () => setSaving(false),
      },
    );
  };

  const tunnel = status.tunnel;
  const statusLine =
    tunnel.state === "starting"
      ? gt`Starting ${{ provider: providerLabel(tunnel.provider) }}…`
      : tunnel.state === "failed"
        ? gt`${{ provider: providerLabel(tunnel.provider) }} failed: ${{ error: tunnel.error }}`
        : tunnel.state === "cli-missing"
          ? gt`The ${{ provider: providerLabel(tunnel.provider) }} command is not installed on this machine.`
          : null;
  const installUrl =
    tunnel.state === "cli-missing" ? publicAccessProviderInfo(tunnel.provider).installUrl : null;

  return (
    <SettingsSection
      {...setting("public-access")}
      description={gt`The address other devices and webhook senders use to reach this machine from outside your network.`}
    >
      <SettingsRow
        title={gt`Public URL`}
        settingKeys={["publicAccess"]}
        managed={savedOff && draft.mode === "off" ? refusedReason : undefined}
        description={
          !canWrite
            ? gt`Your session does not have permission to manage access.`
            : savedOff
              ? undefined
              : refusedReason
        }
        control={
          <ToggleGroup
            aria-label={gt`Public URL`}
            value={[draft.mode]}
            disabled={locked}
            onValueChange={(next) => {
              const mode = next[0] as PublicAccessMode | undefined;
              if (mode !== undefined) edit({ mode });
            }}
          >
            <Toggle value="off">{gt`Off`}</Toggle>
            <Toggle value="url" disabled={refused}>
              {gt`Custom URL`}
            </Toggle>
            <Toggle value="tunnel" disabled={refused}>
              {gt`Tunnel`}
            </Toggle>
          </ToggleGroup>
        }
      />
      {draft.mode === "url" ? (
        <SettingsRow
          title={gt`Custom URL`}
          description={
            !resolved.ok && draft.url.trim() !== "" ? (
              <span className="text-destructive-foreground">
                <T>
                  Enter an absolute http(s) address without a path, such as
                  https://hooks.example.com.
                </T>
              </span>
            ) : resolved.ok && resolved.insecure ? (
              <span className="text-warning-foreground">
                <T>
                  This address uses http://, so pairing codes and webhook tokens travel unencrypted.
                  Prefer https://.
                </T>
              </span>
            ) : (
              gt`Where a reverse proxy or your own tunnel already forwards to this machine.`
            )
          }
          control={
            <Input
              className="w-full sm:w-72"
              nativeInput
              value={draft.url}
              disabled={disabled}
              placeholder="https://hooks.example.com"
              aria-label={gt`Custom URL`}
              onChange={(event) => edit({ url: event.target.value })}
            />
          }
        />
      ) : null}
      {draft.mode === "tunnel" ? (
        <>
          <SettingsRow
            title={gt`Provider`}
            description={gt`T3 Code starts the provider's command line tool for you. Install it first.`}
            control={
              <Select
                value={draft.provider}
                disabled={disabled}
                onValueChange={(next) => {
                  if (typeof next === "string") {
                    edit({ provider: next as PublicAccessTunnelProvider });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-44" aria-label={gt`Tunnel provider`}>
                  <SelectValue>{providerLabel(draft.provider)}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {PUBLIC_ACCESS_PROVIDERS.map(({ provider }) => (
                    <SelectItem hideIndicator key={provider} value={provider}>
                      {providerLabel(provider)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          {info.nameKind !== null ? (
            <SettingsRow
              title={info.nameKind === "zrok-share" ? gt`Reserved share name` : gt`Static domain`}
              description={
                info.nameKind === "zrok-share"
                  ? gt`Optional. A zrok reserved share keeps the same URL across restarts.`
                  : gt`Optional. An ngrok static domain keeps the same URL across restarts.`
              }
              control={
                <Input
                  className="w-full sm:w-72"
                  nativeInput
                  value={draft.name}
                  disabled={disabled}
                  aria-label={
                    info.nameKind === "zrok-share" ? gt`Reserved share name` : gt`Static domain`
                  }
                  onChange={(event) => edit({ name: event.target.value })}
                />
              }
            />
          ) : null}
          {info.hasPort ? (
            <SettingsRow
              title={gt`Funnel port`}
              description={gt`Tailscale Funnel serves HTTPS on port 8443 or 10000.`}
              control={
                <Select
                  value={String(draft.port)}
                  disabled={disabled}
                  onValueChange={(next) => {
                    const port = Number(next);
                    if (PUBLIC_ACCESS_FUNNEL_PORTS.some((allowed) => allowed === port)) {
                      edit({ port });
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="w-28" aria-label={gt`Funnel port`}>
                    <SelectValue>{draft.port}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {PUBLIC_ACCESS_FUNNEL_PORTS.map((port) => (
                      <SelectItem hideIndicator key={port} value={String(port)}>
                        {port}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              }
            />
          ) : null}
          {publicAccessTunnelIsEphemeral(draft) ? (
            <p className="px-4 py-3 text-xs text-warning-foreground">
              {draft.provider === "zrok"
                ? gt`Without a reserved share name, this URL changes every time the tunnel starts, so webhooks stop reaching it.`
                : draft.provider === "ngrok"
                  ? gt`Without a static domain, this URL changes every time the tunnel starts, so webhooks stop reaching it.`
                  : gt`A quick tunnel gets a new URL every time it starts, so it does not suit webhooks. For a stable address, run a named tunnel yourself and enter it as a Custom URL.`}
            </p>
          ) : null}
        </>
      ) : null}
      {dirty ? (
        <div className="flex justify-end gap-2 px-4 py-3">
          <Button size="xs" variant="outline" disabled={saving} onClick={() => setEdited(null)}>
            <T>Discard</T>
          </Button>
          <Button
            size="xs"
            disabled={locked || !resolved.ok || (refused && draft.mode !== "off")}
            onClick={save}
          >
            {saving ? gt`Saving…` : gt`Save`}
          </Button>
        </div>
      ) : null}
      {status.effectiveUrl !== undefined || statusLine !== null ? (
        <SettingsRow
          title={statusLine === null ? gt`Public URL` : gt`Status`}
          description={
            statusLine !== null ? (
              <span className={tunnel.state === "starting" ? undefined : "text-warning-foreground"}>
                {statusLine}
              </span>
            ) : (
              <span className="break-all">{status.effectiveUrl}</span>
            )
          }
          control={
            installUrl !== null ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void ensureLocalApi().shell.openExternal(installUrl)}
              >
                <T>Install</T>
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : status.effectiveUrl !== undefined ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => copyToClipboard(status.effectiveUrl!, status.effectiveUrl!)}
              >
                {isCopied ? gt`Copied` : gt`Copy`}
              </Button>
            ) : null
          }
        />
      ) : null}
    </SettingsSection>
  );
}
