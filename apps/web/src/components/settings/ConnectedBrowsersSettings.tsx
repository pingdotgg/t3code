import {
  AuthAccessWriteScope,
  AuthBrowserBridgeConnectScope,
  AuthSettingsWriteScope,
  type PreviewBackendSummary,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { RefreshCw } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "~/state/query";
import { authEnvironment } from "~/state/auth";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

const BACKEND_KIND_LABELS: Readonly<Record<PreviewBackendSummary["kind"], string | Msg>> = {
  desktop: msg({ context: "browser backend kind" })`Desktop`,
  headless: msg({ context: "browser backend kind" })`Built-in`,
  "external-cdp": msg({ context: "browser backend kind" })`External`,
  extension: msg({ context: "browser backend kind" })`Extension`,
};

const AUTOMATIC_BACKEND_VALUE = "__automatic__";

export function ConnectedBrowsersSettings() {
  const gt = useGT();
  const resolveMessage = useMessages();
  const searchableSetting = useSearchableSetting();
  const { environment } = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = environment?.environmentId ?? primaryEnvironmentId;
  const backends = useEnvironmentQuery(
    environmentId === null ? null : previewEnvironment.listBackends({ environmentId, input: {} }),
  );
  const defaultBackendId = useScopedSettings((settings) => settings.defaultBrowserBackendId);
  const updateSettings = useUpdateScopedSettings();
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canConnectBridge = useEnvironmentScope(environmentId, AuthBrowserBridgeConnectScope);
  const canPair = environmentId !== null && canWriteAccess && canConnectBridge;
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [pairingCredential, setPairingCredential] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);

  const savedCdpEndpoint = useScopedSettings((settings) => settings.externalChromiumCdpEndpoint);
  const [cdpEndpointDraft, setCdpEndpointDraft] = useState<string | null>(null);
  const [cdpProbe, setCdpProbe] = useState<{
    readonly status: "idle" | "testing" | "ok" | "error";
    readonly label?: string;
    readonly detail?: string;
  }>({ status: "idle" });
  const cdpEndpoint = cdpEndpointDraft ?? savedCdpEndpoint ?? "";
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const probeChromiumCdp = useAtomCommand(previewEnvironment.probeChromiumCdp, {
    reportFailure: false,
  });

  const testCdpEndpoint = async () => {
    if (environmentId === null || cdpProbe.status === "testing") return;
    const endpoint = cdpEndpoint.trim();
    if (endpoint.length === 0) {
      setCdpProbe({ status: "error", detail: gt`Enter a CDP endpoint to test.` });
      return;
    }
    setCdpProbe({ status: "testing" });
    const result = await probeChromiumCdp({ environmentId, input: { endpoint } });
    if (result._tag === "Success") {
      if (result.value.ok) {
        setCdpProbe({ status: "ok", label: result.value.label ?? gt`Chromium` });
        // The probe may have just enabled remote debugging; show the backend as online now.
        backends.refresh();
      } else
        setCdpProbe({
          status: "error",
          detail: result.value.error ?? gt`The endpoint did not answer.`,
        });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setCdpProbe({ status: "idle" });
      return;
    }
    const error = squashAtomCommandFailure(result);
    setCdpProbe({
      status: "error",
      detail: error instanceof Error ? error.message : gt`The endpoint did not answer.`,
    });
  };

  const saveCdpEndpoint = () => {
    const endpoint = cdpEndpoint.trim();
    updateSettings(
      { externalChromiumCdpEndpoint: endpoint.length === 0 ? null : endpoint },
      { onSaved: backends.refresh },
    );
    setCdpEndpointDraft(null);
  };

  const resetCdpEndpoint = () => {
    updateSettings({ externalChromiumCdpEndpoint: null }, { onSaved: backends.refresh });
    setCdpEndpointDraft(null);
    setCdpProbe({ status: "idle" });
  };

  const discovered = backends.data?.backends ?? null;
  const savedDefaultMissing =
    defaultBackendId !== null &&
    discovered !== null &&
    !discovered.some((backend) => backend.id === defaultBackendId);

  const pair = async () => {
    if (environmentId === null || pairing) return;
    setPairing(true);
    const result = await createPairingCredential({
      environmentId,
      input: { scopes: [AuthBrowserBridgeConnectScope] },
    });
    if (result._tag === "Success") {
      setPairingCredential(result.value.credential);
    } else if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not create a pairing code`,
        description: error instanceof Error ? error.message : undefined,
      });
    }
    setPairing(false);
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("browser-connected-browsers")}
        title={gt`Connected browsers`}
        description={gt`Browsers this environment can drive, including browser extensions connected to it.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={backends.isPending}
            onClick={backends.refresh}
          >
            <RefreshCw />
            <T>Refresh</T>
          </Button>
        }
      >
        <div className="mt-2 overflow-hidden rounded-lg border border-border/60">
          {discovered === null ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              {backends.error ?? <T>Looking for browsers…</T>}
            </p>
          ) : discovered.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              <T>No browsers are connected to this environment.</T>
            </p>
          ) : (
            discovered.map((backend, index) => (
              <div
                key={backend.id}
                className={
                  index > 0
                    ? "flex items-center gap-3 border-t border-border/60 px-3 py-2"
                    : "flex items-center gap-3 px-3 py-2"
                }
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-foreground">{backend.label}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {resolveMessage(BACKEND_KIND_LABELS[backend.kind])}
                    {backend.profiles.length > 0
                      ? ` · ${backend.profiles.map((profile) => profile.name).join(", ")}`
                      : null}
                  </span>
                </span>
                <span
                  className={
                    backend.available
                      ? "text-xs text-success-foreground"
                      : "text-xs text-muted-foreground"
                  }
                >
                  {backend.available ? <T>Online</T> : <T>Offline</T>}
                </span>
              </div>
            ))
          )}
        </div>
      </SettingsRow>

      <SettingsRow
        {...searchableSetting("browser-default-backend")}
        serverScoped
        settingKeys={["defaultBrowserBackendId"]}
        title={gt`Default web browser`}
        description={gt`Where agent browser tabs open. Automatic uses this environment's built-in browser.`}
        resetAction={
          defaultBackendId !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset default web browser to default`}
              onClick={() =>
                updateSettings({
                  defaultBrowserBackendId: DEFAULT_SERVER_SETTINGS.defaultBrowserBackendId,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={defaultBackendId ?? AUTOMATIC_BACKEND_VALUE}
            onValueChange={(value) =>
              updateSettings({
                defaultBrowserBackendId: value === AUTOMATIC_BACKEND_VALUE ? null : value,
              })
            }
          >
            <SelectTrigger size="sm" className="min-w-48" aria-label={gt`Default web browser`}>
              <SelectValue>
                {defaultBackendId === null
                  ? gt`Automatic (Built-in)`
                  : (discovered?.find((backend) => backend.id === defaultBackendId)?.label ??
                    defaultBackendId)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={AUTOMATIC_BACKEND_VALUE}>
                <T>Automatic (Built-in)</T>
              </SelectItem>
              {discovered?.map((backend) => (
                <SelectItem key={backend.id} value={backend.id}>
                  {backend.label}
                </SelectItem>
              ))}
              {savedDefaultMissing && defaultBackendId !== null ? (
                <SelectItem value={defaultBackendId}>
                  {defaultBackendId} · <T>Unavailable</T>
                </SelectItem>
              ) : null}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...searchableSetting("browser-chromium-cdp")}
        serverScoped
        settingKeys={["externalChromiumCdpEndpoint"]}
        title={gt`Chromium remote debugging (CDP)`}
        description={gt`Agents can drive your own Chrome, Edge, Brave, Arc, or Vivaldi. Chrome 144+ enables remote debugging from chrome://inspect/#remote-debugging; other versions start with --remote-debugging-port=9222. The endpoint must stay on this machine.`}
        resetAction={
          savedCdpEndpoint !== null ? (
            <SettingResetButton
              ariaLabel={gt`Reset CDP endpoint to default`}
              onClick={resetCdpEndpoint}
            />
          ) : null
        }
      >
        <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="grid min-w-0 flex-1 gap-1.5">
            <Label htmlFor="chromium-cdp-endpoint">
              <T>CDP endpoint</T>
            </Label>
            <Input
              id="chromium-cdp-endpoint"
              value={cdpEndpoint}
              placeholder="http://127.0.0.1:9222"
              onChange={(event) => {
                setCdpEndpointDraft(event.target.value);
                setCdpProbe({ status: "idle" });
              }}
            />
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={cdpProbe.status === "testing"}
              onClick={() => void testCdpEndpoint()}
            >
              {cdpProbe.status === "testing" ? <T>Testing…</T> : <T>Test connection</T>}
            </Button>
            <Button size="sm" disabled={!canWriteSettings} onClick={saveCdpEndpoint}>
              <T>Save</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!canWriteSettings || savedCdpEndpoint === null}
              onClick={resetCdpEndpoint}
            >
              <T>Reset</T>
            </Button>
          </div>
        </div>
        {cdpProbe.status === "ok" ? (
          <p className="mt-2 text-sm text-success-foreground">
            <T>Connected</T>
            {cdpProbe.label === undefined ? null : ` · ${cdpProbe.label}`}
          </p>
        ) : null}
        {cdpProbe.status === "error" ? (
          <p className="mt-2 text-sm text-destructive-foreground">
            {cdpProbe.detail ?? <T>Could not connect. Check that remote debugging is enabled.</T>}
          </p>
        ) : null}
        {!canWriteSettings ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <T>This connection lacks permission to change settings.</T>
          </p>
        ) : null}
      </SettingsRow>

      <SettingsRow
        {...searchableSetting("browser-extension-pairing")}
        title={gt`Pair a browser extension`}
        description={gt`Connect Zen Browser or Firefox to let agents drive tabs in your own browser.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!canPair || pairing}
            onClick={() => void pair()}
          >
            {pairing ? <T>Creating code…</T> : <T>Pair browser extension</T>}
          </Button>
        }
      >
        {pairingCredential === null ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {!canPair ? (
              <T>
                Pairing needs permission to manage access and connect browser extensions on this
                environment.
              </T>
            ) : (
              <T>
                Load the T3 Code extension in Zen Browser, then pair it with the one-time code from
                this page. You can revoke this access in Sharing &amp; access at any time.
              </T>
            )}
          </p>
        ) : (
          <div className="mt-2 rounded-lg border border-border/60 p-3">
            <p className="mb-2 text-sm text-muted-foreground">
              <T>
                Load the T3 Code extension in Zen Browser, then paste this one-time code into the
                extension. You can revoke this access in Sharing &amp; access at any time.
              </T>
            </p>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1.5 font-mono text-sm">
                {pairingCredential}
              </code>
              <Button
                size="sm"
                variant="outline"
                onClick={() => copyToClipboard(pairingCredential, undefined)}
              >
                {isCopied ? <T>Copied</T> : <T>Copy</T>}
              </Button>
            </div>
          </div>
        )}
      </SettingsRow>
    </>
  );
}
