import { useGT } from "gt-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PHONE_PUSH_TITLE } from "../phonePush";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { isAllowedNtfyServerUrl } from "./ntfyServerUrl";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const DEFAULT_NTFY_SERVER_URL = "https://ntfy.sh";

export function NtfySettings() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["ntfyServerUrl", "ntfyTopic"]);
  const sendTest = useAtomCommand(serverEnvironment.notifyPhone, { reportFailure: false });
  const [status, setStatus] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [urlInvalid, setUrlInvalid] = useState(false);
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  const target = targets[0];

  return (
    <>
      <SettingsRow
        {...setting("ntfy-server")}
        description={
          urlInvalid
            ? gt`Enter the full address, starting with https://. http:// works only for this computer.`
            : gt`Server that sends catch-up pushes to your phone when a thread finishes or needs you while this app is not in focus. Use your own ntfy server or the public one.`
        }
        serverScoped
        settingKeys={["ntfyServerUrl"]}
        resetAction={
          mixed || settings.ntfyServerUrl !== DEFAULT_NTFY_SERVER_URL ? (
            <SettingResetButton
              ariaLabel={gt`Reset ntfy server to default`}
              onClick={() => {
                setUrlInvalid(false);
                updateSettings({ ntfyServerUrl: DEFAULT_NTFY_SERVER_URL });
              }}
            />
          ) : null
        }
        control={
          <Input
            key={`${scopeKey}:${mixed}:${settings.ntfyServerUrl}`}
            aria-label={gt`ntfy server`}
            aria-invalid={urlInvalid || undefined}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mixed ? gt`Mixed` : DEFAULT_NTFY_SERVER_URL}
            defaultValue={mixed ? "" : settings.ntfyServerUrl}
            onBlur={(event) => {
              const value = event.target.value.trim();
              const invalid = value !== "" && !isAllowedNtfyServerUrl(value);
              setUrlInvalid(invalid);
              if (value !== "" && !invalid && (mixed || value !== settings.ntfyServerUrl))
                updateSettings({ ntfyServerUrl: value });
            }}
          />
        }
      />
      <SettingsRow
        {...setting("ntfy-topic")}
        description={
          status ?? gt`Pushes go to this topic. Leave it empty to turn phone pushes off.`
        }
        serverScoped
        settingKeys={["ntfyTopic"]}
        resetAction={
          mixed || settings.ntfyTopic !== "" ? (
            <SettingResetButton
              ariaLabel={gt`Clear ntfy topic`}
              onClick={() => updateSettings({ ntfyTopic: "" })}
            />
          ) : null
        }
        control={
          <div className="flex w-full items-center gap-2">
            <Input
              key={`${scopeKey}:${mixed}:${settings.ntfyTopic}`}
              aria-label={gt`ntfy topic`}
              autoCapitalize="none"
              spellCheck={false}
              placeholder={mixed ? gt`Mixed` : gt`Off`}
              defaultValue={mixed ? "" : settings.ntfyTopic}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (mixed || value !== settings.ntfyTopic) updateSettings({ ntfyTopic: value });
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={sending || target === undefined}
              onClick={async () => {
                if (target === undefined) return;
                setSending(true);
                setStatus(null);
                const result = await sendTest({
                  environmentId: target.environmentId,
                  input: { title: PHONE_PUSH_TITLE, body: gt`Test push from Biscuit Code` },
                });
                setSending(false);
                setStatus(
                  result._tag === "Success" && result.value.sent
                    ? gt`Test push sent.`
                    : gt`Test push not sent. Check the topic and that the server is reachable.`,
                );
              }}
            >
              {gt`Send test`}
            </Button>
          </div>
        }
      />
    </>
  );
}
