import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { normalizeExternalFileAppExtension } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState, useTransition } from "react";
import { externalFileAppName, externalFileAppsAtom } from "~/externalFileApps";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ExternalFileAppsSettings() {
  const gt = useGT();
  const bridge = window.desktopBridge;
  const settings = useAtomValue(externalFileAppsAtom);
  const refresh = useAtomRefresh(externalFileAppsAtom);
  const [extension, setExtension] = useState("");
  const [pending, startTransition] = useTransition();
  if (!bridge?.configureExternalFileApp) return null;

  if (!AsyncResult.isSuccess(settings)) {
    return (
      <SettingsSection id="external-file-apps" title={gt("External file apps")}>
        {AsyncResult.isFailure(settings) ? (
          <SettingsRow
            title={gt("Could not load external file app settings")}
            control={
              <Button variant="outline" size="sm" disabled={settings.waiting} onClick={refresh}>
                {gt("Retry")}
              </Button>
            }
          />
        ) : (
          <SettingsRow title={gt("Loading…")} />
        )}
      </SettingsSection>
    );
  }
  if (!settings.value) return null;
  const { fileManager, byExtension } = settings.value;
  const normalizedExtension = normalizeExternalFileAppExtension(extension);
  const configure = (key: string | null, reset = false, clearInput = false) => {
    startTransition(async () => {
      try {
        const updated = await bridge.configureExternalFileApp?.({ extension: key, reset });
        if (updated) {
          refresh();
          if (clearInput) setExtension("");
        }
      } catch {
        toastManager.add({ type: "error", title: gt("Could not save the application choice") });
      }
    });
  };

  const actions = (key: string | null, application: string | null) => (
    <div className="flex items-center gap-2">
      <Button variant="outline" size="sm" disabled={pending} onClick={() => configure(key)}>
        {application ? gt("Change app") : gt("Choose app")}
      </Button>
      {application && (
        <Button
          variant="ghost"
          size="sm"
          disabled={pending}
          aria-label={
            key === null
              ? gt("Reset file manager")
              : gt("Remove app for {extension}", { extension: key })
          }
          onClick={() => configure(key, true)}
        >
          {key === null ? gt("Reset") : gt("Remove")}
        </Button>
      )}
    </div>
  );
  return (
    <SettingsSection id="external-file-apps" title={gt("External file apps")}>
      <SettingsRow
        title={gt("File manager")}
        description={
          fileManager ? (
            externalFileAppName(fileManager)
          ) : (
            <T>Use the system file manager to show file locations.</T>
          )
        }
        control={actions(null, fileManager)}
      />
      {Object.entries(byExtension)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, application]) => (
          <SettingsRow
            key={key}
            title={key}
            description={externalFileAppName(application)}
            control={actions(key, application)}
          />
        ))}
      <SettingsRow
        title={gt("Default app by extension")}
        description={<T>Choose which app opens a local file when you open it outside T3 Code.</T>}
        control={
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending && normalizedExtension) configure(normalizedExtension, false, true);
            }}
          >
            <div className="w-24">
              <Input
                size="sm"
                aria-label={gt("File extension")}
                placeholder=".pdf"
                value={extension}
                onChange={(event) => setExtension(event.target.value)}
              />
            </div>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={pending || !normalizedExtension}
            >
              <T>Choose app</T>
            </Button>
          </form>
        }
      />
    </SettingsSection>
  );
}
