import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { usePrimaryEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ChromeSiteSettings } from "./ChromeSiteSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ChromeExtensionSettings() {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const environmentId = usePrimaryEnvironmentId();
  const environment = usePrimaryEnvironment();
  const supported = environment?.serverConfig?.environment.capabilities.chromeExtension === true;
  const canSetup = useAtomValue(
    serverEnvironment.setupChromeNativeHost.permissionAtom(environmentId),
  );
  const setupNativeHost = useAtomCommand(serverEnvironment.setupChromeNativeHost, {
    reportFailure: true,
  });
  const { data: status, refresh } = useEnvironmentQuery(
    environmentId !== null && supported
      ? serverEnvironment.chromeExtensionStatus({ environmentId, input: {} })
      : null,
    messages,
  );
  const [pending, setPending] = useState<"repair" | "remove" | null>(null);

  const showFolder = async () => {
    const folder = await window.desktopBridge?.revealChromeExtension();
    if (!folder) {
      toastManager.add({
        type: "error",
        title: gt`This build has no Chrome extension folder`,
        description: gt`Build it with ${{ command: "vp run --filter @t3tools/chrome-extension build" }}.`,
      });
    }
  };

  const setup = async (action: "repair" | "remove") => {
    if (environmentId === null) return;
    setPending(action);
    await setupNativeHost({ environmentId, input: { action } });
    setPending(null);
    refresh();
  };

  if (!supported) {
    return (
      <SettingsSection id="browser-chrome-extension" title={gt`Chrome extension`}>
        <SettingsRow
          {...searchableSetting("chrome-extension")}
          description={gt`Update T3 Code on this computer to let agents use your own Chrome.`}
        />
      </SettingsSection>
    );
  }

  const nativeHost = status?.nativeHost;
  const profiles = status?.profiles ?? [];
  const connectionStatus =
    status === null
      ? undefined
      : !status.connected
        ? gt`Not connected`
        : profiles.length > 1
          ? gt`${plural({ count: profiles.length }, { one: part`Connected in ${{ count: profiles.length }} profile`, other: part`Connected in ${{ count: profiles.length }} profiles` })}`
          : gt`Connected · version ${{ version: status.extensionVersion ?? "?" }}`;
  const hostStatus =
    nativeHost === undefined
      ? undefined
      : !nativeHost.supported
        ? gt`Not available on this system yet. See the Chrome extension guide for supported systems.`
        : nativeHost.disabled
          ? gt`Removed. Chrome cannot reach T3 Code until you repair it.`
          : nativeHost.browsers.length === 0
            ? gt`Not installed in any browser yet.`
            : gt`Installed for ${{ browsers: nativeHost.browsers.join(", ") }}.`;

  return (
    <SettingsSection id="browser-chrome-extension" title={gt`Chrome extension`}>
      <SettingsRow
        {...searchableSetting("chrome-extension")}
        description={gt`Let agents use tabs you share in your own Chrome, with your sign-ins. Agents can use only tabs in the T3 Code tab group. The built-in browser stays separate.`}
        status={connectionStatus}
        control={
          isElectron ? (
            <Button type="button" size="sm" variant="outline" onClick={() => void showFolder()}>
              <T>Show extension folder</T>
            </Button>
          ) : undefined
        }
      >
        {profiles.length > 0 ? (
          <ul className="grid gap-1 text-xs">
            {profiles.map((profile) => (
              <li key={`${profile.profile}\u0000${profile.browser}`} className="min-w-0">
                <span className="font-medium text-foreground">{profile.profile}</span>
                <span className="text-muted-foreground">
                  {[
                    profile.email !== undefined && profile.email !== profile.profile
                      ? profile.email
                      : null,
                    profile.browser,
                    profile.userDataDir ?? null,
                  ]
                    .filter((part) => part !== null)
                    .map((part) => ` · ${part}`)
                    .join("")}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {status?.connected === true ? null : (
          <ol className="grid list-decimal gap-1 pl-5 text-muted-foreground text-xs">
            {isElectron ? (
              <li>
                <T>Click Show extension folder.</T>
              </li>
            ) : (
              <li>
                <T>
                  The extension ships with the T3 Code desktop app. Install it on the computer where
                  you use Chrome.
                </T>
              </li>
            )}
            <li>
              <T>
                In Chrome, open <code>chrome://extensions</code> and turn on Developer mode.
              </T>
            </li>
            <li>
              <T>Click Load unpacked and choose the extension folder.</T>
            </li>
          </ol>
        )}
      </SettingsRow>
      <SettingsRow
        title={gt`Chrome connection`}
        description={gt`How the extension reaches T3 Code on this computer, without opening a network port. The desktop app sets it up when it starts.`}
        status={hostStatus}
        control={
          nativeHost?.supported === true ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canSetup || pending !== null}
                onClick={() => void setup("repair")}
              >
                {pending === "repair" ? gt`Repairing` : gt`Repair Chrome connection`}
              </Button>
              {nativeHost.browsers.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  disabled={!canSetup || pending !== null}
                  onClick={() => void setup("remove")}
                >
                  {pending === "remove"
                    ? gt`Removing`
                    : gt({ context: "verb, removes the Chrome connection" })`Remove`}
                </Button>
              ) : null}
            </div>
          ) : undefined
        }
      />
      <ChromeSiteSettings />
    </SettingsSection>
  );
}
