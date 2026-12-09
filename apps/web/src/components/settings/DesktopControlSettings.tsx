import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  MAX_DESKTOP_POLICY_LIST_ENTRIES,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function parseDesktopAppListInput(raw: string): ReadonlyArray<string> {
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseSensitiveWebsitesInput(raw: string): ReadonlyArray<string> {
  return raw
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function formatDesktopAppList(entries: ReadonlyArray<string>): string {
  return entries.join("\n");
}

export function DesktopControlSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { scope, connectedEnvironments } = useSettingsScope();
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperatePolicy = useAtomValue(
    serverEnvironment.setDesktopPolicyLists.permissionAtom(environmentId),
  );
  const getPolicy = useAtomCommand(serverEnvironment.getDesktopPolicy, { reportFailure: false });
  const setLists = useAtomCommand(serverEnvironment.setDesktopPolicyLists, {
    reportFailure: false,
  });

  const [allowlistDraft, setAllowlistDraft] = useState("");
  const [sensitiveAppsDraft, setSensitiveAppsDraft] = useState("");
  const [sensitiveOriginsDraft, setSensitiveOriginsDraft] = useState("");
  const [savedAllowlist, setSavedAllowlist] = useState("");
  const [savedSensitiveApps, setSavedSensitiveApps] = useState("");
  const [savedSensitiveOrigins, setSavedSensitiveOrigins] = useState("");
  const [saving, setSaving] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads persisted desktop policy lists from the connected server RPC
  useEffect(() => {
    if (!environmentId || !canOperatePolicy) return;
    let cancelled = false;
    void getPolicy({ environmentId, input: {} }).then((result) => {
      if (cancelled || result._tag !== "Success") return;
      const nextAllowlist = formatDesktopAppList(result.value.allowlist);
      const nextSensitive = formatDesktopAppList(result.value.sensitiveApps);
      const nextSensitiveOrigins = formatDesktopAppList(result.value.sensitiveOrigins);
      setAllowlistDraft(nextAllowlist);
      setSensitiveAppsDraft(nextSensitive);
      setSensitiveOriginsDraft(nextSensitiveOrigins);
      setSavedAllowlist(nextAllowlist);
      setSavedSensitiveApps(nextSensitive);
      setSavedSensitiveOrigins(nextSensitiveOrigins);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, canOperatePolicy, getPolicy]);

  const listsDirty =
    allowlistDraft !== savedAllowlist ||
    sensitiveAppsDraft !== savedSensitiveApps ||
    sensitiveOriginsDraft !== savedSensitiveOrigins;

  const handleSaveLists = async () => {
    if (!environmentId || !canOperatePolicy || saving) return;
    const allowlist = parseDesktopAppListInput(allowlistDraft);
    const sensitiveApps = parseDesktopAppListInput(sensitiveAppsDraft);
    const sensitiveOrigins = parseSensitiveWebsitesInput(sensitiveOriginsDraft);
    if (
      allowlist.length > MAX_DESKTOP_POLICY_LIST_ENTRIES ||
      sensitiveApps.length > MAX_DESKTOP_POLICY_LIST_ENTRIES ||
      sensitiveOrigins.length > MAX_DESKTOP_POLICY_LIST_ENTRIES
    ) {
      toastManager.add({
        type: "error",
        title: gt`Too many desktop app entries`,
        description: gt`Each list supports at most 100 entries.`,
      });
      return;
    }
    setSaving(true);
    const result = await setLists({
      environmentId,
      input: {
        allowlist: [...allowlist],
        sensitiveApps: [...sensitiveApps],
        sensitiveOrigins: [...sensitiveOrigins],
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save desktop app lists`,
        description: formatEnvironmentQueryError(result.cause),
      });
      return;
    }
    // The server normalizes websites to hosts and drops invalid ones; show what it stored.
    const stored = await getPolicy({ environmentId, input: {} });
    const saved =
      stored._tag === "Success" ? stored.value : { allowlist, sensitiveApps, sensitiveOrigins };
    const nextAllowlist = formatDesktopAppList(saved.allowlist);
    const nextSensitive = formatDesktopAppList(saved.sensitiveApps);
    const nextSensitiveOrigins = formatDesktopAppList(saved.sensitiveOrigins);
    setAllowlistDraft(nextAllowlist);
    setSensitiveAppsDraft(nextSensitive);
    setSensitiveOriginsDraft(nextSensitiveOrigins);
    setSavedAllowlist(nextAllowlist);
    setSavedSensitiveApps(nextSensitive);
    setSavedSensitiveOrigins(nextSensitiveOrigins);
  };

  return (
    <>
      <SettingsRow
        {...searchableSetting("agent-desktop-access")}
        serverScoped
        settingKeys={["enableAgentDesktopAccess"]}
        description={gt`Allow new agent sessions on Windows to view and control the desktop behind the policy checkpoint.`}
        control={
          <ScopedSwitch
            settingKeys={["enableAgentDesktopAccess"]}
            checked={settings.enableAgentDesktopAccess}
            disabled={
              !canWriteSettings ||
              projectScope ||
              connectedEnvironments.length === 0 ||
              !environmentId
            }
            aria-label={gt`Agent desktop control (Windows)`}
            onCheckedChange={(checked) =>
              updateSettings({ enableAgentDesktopAccess: Boolean(checked) })
            }
          />
        }
      />
      <SettingsRow
        {...searchableSetting("desktop-allowlist")}
        description={gt`Process names allowed without prompts at Write or Execute level (for example, notepad). One per line or comma-separated.`}
      >
        <div className="mt-2 space-y-2">
          <Textarea
            rows={3}
            value={allowlistDraft}
            disabled={!environmentId || !canOperatePolicy || projectScope || saving}
            aria-label={gt`Desktop allowlist`}
            placeholder="notepad"
            onChange={(event) => setAllowlistDraft(event.target.value)}
          />
        </div>
      </SettingsRow>
      <SettingsRow
        {...searchableSetting("desktop-sensitive-apps")}
        description={gt`Process names that always ask for approval, even at Full level. One per line or comma-separated.`}
      >
        <div className="mt-2 space-y-2">
          <Textarea
            rows={3}
            value={sensitiveAppsDraft}
            disabled={!environmentId || !canOperatePolicy || projectScope || saving}
            aria-label={gt`Sensitive desktop apps`}
            placeholder="1password"
            onChange={(event) => setSensitiveAppsDraft(event.target.value)}
          />
        </div>
      </SettingsRow>
      <SettingsRow
        {...searchableSetting("desktop-sensitive-websites")}
        description={gt`Agents' clicks, scripts, and dialogs on these sites, and screenshots without consent, need your approval. One host per line, subdomains included. Common mail, payment, and sign-in sites are already covered.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!environmentId || !canOperatePolicy || projectScope || saving || !listsDirty}
            onClick={() => void handleSaveLists()}
          >
            {saving ? gt`Saving…` : gt`Save lists`}
          </Button>
        }
      >
        <div className="mt-2 space-y-2">
          <Textarea
            rows={3}
            value={sensitiveOriginsDraft}
            disabled={!environmentId || !canOperatePolicy || projectScope || saving}
            aria-label={gt`Sensitive websites`}
            placeholder="bank.example.com"
            onChange={(event) => setSensitiveOriginsDraft(event.target.value)}
          />
        </div>
      </SettingsRow>
    </>
  );
}
