import { LabServantBrowser, type EnvironmentId, type LabServantClient } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { ScopedSwitch } from "../settings/ScopedSwitch";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "../settings/useScopedSettings";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { LABSERVANT_BROWSER_NAMES } from "./labservantBrowser";
import { labservantRead } from "./labservantState";

const NO_CLIENT = "";
const NO_SCOPE_CHANGE = () => {};

/** LabServant's preferences on one server; the folders stay in Settings → Labs. */
export function LabServantPreferences({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  return (
    <SettingsScopeProvider
      search={{ machine: environmentId }}
      singleEnvironment
      onChange={NO_SCOPE_CHANGE}
    >
      <div className="mx-auto w-full max-w-3xl px-5 pt-5 pb-10">
        <Rows environmentId={environmentId} />
      </div>
    </SettingsScopeProvider>
  );
}

function Rows({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useScopedSettings().labservant;
  const update = useUpdateScopedSettings();
  const read = useAtomCommand(labservantRead, { reportFailure: false });
  const [clients, setClients] = useState<ReadonlyArray<LabServantClient>>([]);
  const load = useEffectEvent((target: EnvironmentId) => {
    void read({ environmentId: target, input: { _tag: "clients" } }).then((result) => {
      if (result._tag === "Success" && result.value._tag === "clients") {
        setClients(result.value.clients);
      }
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the server's client databases for the default client picker
  useEffect(() => load(environmentId), [environmentId]);
  const clientNames = clients.map((client) => client.name);
  const browserLabels = {
    ...LABSERVANT_BROWSER_NAMES,
    default: gt("System default"),
    chrome: "Google Chrome",
    edge: "Microsoft Edge",
  };
  if (settings.defaultClient !== "" && !clientNames.includes(settings.defaultClient)) {
    clientNames.push(settings.defaultClient);
  }
  return (
    <SettingsSection title={gt("Preferences")}>
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Default client")}
        description={gt("The client database a new environment copies unless you pick another.")}
        control={
          <Select
            value={settings.defaultClient}
            onValueChange={(value) => update({ labservant: { defaultClient: value ?? NO_CLIENT } })}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt("Default client")}>
              <SelectValue>
                {settings.defaultClient === "" ? gt("First available") : settings.defaultClient}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value={NO_CLIENT}>
                <T>First available</T>
              </SelectItem>
              {clientNames.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Database copy")}
        description={
          settings.cloneProfile === "development"
            ? gt("Development copies all application data and leaves Telescope tables empty.")
            : gt("Full copies everything, including Telescope history.")
        }
        control={
          <Select
            value={settings.cloneProfile}
            onValueChange={(value) => {
              if (value === "development" || value === "full")
                update({ labservant: { cloneProfile: value } });
            }}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt("Database copy")}>
              <SelectValue>
                {settings.cloneProfile === "development" ? gt("Development") : gt("Full")}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="development">
                <T>Development</T>
              </SelectItem>
              <SelectItem value="full">
                <T>Full</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Browser")}
        description={gt(
          "Sites and login pages open in this browser on the Mac that runs LabServant.",
        )}
        control={
          <Select<LabServantBrowser>
            value={settings.browser}
            onValueChange={(browser) => update({ labservant: { browser: browser ?? "default" } })}
          >
            <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt("Browser")}>
              <SelectValue>{browserLabels[settings.browser]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {LabServantBrowser.literals.map((browser) => (
                <SelectItem key={browser} value={browser}>
                  {browserLabels[browser]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("PHP version")}
        description={gt(
          "The Herd PHP version new sites are isolated to. Empty uses Herd's default.",
        )}
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-56"
            value={settings.phpVersion}
            onCommit={(next) => update({ labservant: { phpVersion: next } })}
            placeholder="8.3"
            spellCheck={false}
            aria-label={gt("PHP version")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Admin user")}
        description={gt("The user a login link signs in as.")}
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-56"
            value={settings.adminUser}
            onCommit={(next) => update({ labservant: { adminUser: next } })}
            spellCheck={false}
            aria-label={gt("Admin user")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Start the dev stack after create")}
        description={gt("New environments start php artisan dev once they're ready.")}
        control={
          <ScopedSwitch
            settingKeys={["labservant"]}
            checked={settings.startAfterCreate}
            onCheckedChange={(checked) =>
              update({ labservant: { startAfterCreate: Boolean(checked) } })
            }
            aria-label={gt("Start the dev stack after create")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["labservant"]}
        title={gt("Notify when a job ends")}
        description={gt(
          "A sound and desktop notification when a LabServant job finishes, as your notification settings allow.",
        )}
        control={
          <ScopedSwitch
            settingKeys={["labservant"]}
            checked={settings.notifyOnJobEnd}
            onCheckedChange={(checked) =>
              update({ labservant: { notifyOnJobEnd: Boolean(checked) } })
            }
            aria-label={gt("Notify when a job ends")}
          />
        }
      />
      <SettingsRow
        title={gt("Folders")}
        description={
          <T>
            The source checkout and environments folder are in{" "}
            <Link to="/settings/labs" className="underline underline-offset-2">
              Settings → Labs
            </Link>
            .
          </T>
        }
      />
    </SettingsSection>
  );
}
