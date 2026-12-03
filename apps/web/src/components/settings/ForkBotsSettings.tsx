import { resolvePastedPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import { useRef } from "react";

import { Input } from "../ui/input";
import { ForkBotRowLayoutRow } from "./ForkBotRowLayout";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { ForkBotQueue } from "./ForkBotQueue";
import { ForkBotsMap } from "./ForkBotsMap";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** fork: bots. Settings → Bots: the bots directory, the sidebar's bot rows, your queue, and the fleet map. */
export function ForkBotsSettings() {
  const setting = useSearchableSetting();
  const { scope } = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // The map draws one machine's fleet: the selected one, else the primary.
  const environmentId =
    ("environmentId" in scope ? scope.environmentId : null) ?? primaryEnvironmentId;
  return (
    <SettingsPageContainer>
      <ForkBotsSettingsSection />
      <SettingsSection {...setting("fork-bot-queue")}>
        <ForkBotQueue environmentId={environmentId} />
      </SettingsSection>
      <SettingsSection {...setting("fork-bots-map")}>
        <ForkBotsMap environmentId={environmentId} />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

// Bots are per machine, so the row edits server settings only.
function ForkBotsSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["forkBotsDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  if (scope.kind !== "all" && scope.kind !== "environment") return null;
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  return (
    <SettingsSection title={gt({ context: "settings section" })`Bots`}>
      <SettingsRow
        {...setting("fork-bots-directory")}
        description={gt`Folder of bot files, one Markdown file per bot. A thread given a bot keeps that standing job. Leave empty to turn bots off.`}
        serverScoped
        settingKeys={["forkBotsDirectory"]}
        resetAction={
          mixed || settings.forkBotsDirectory !== "" ? (
            <SettingResetButton
              ariaLabel={gt`Clear the bots directory`}
              onClick={() => updateSettings({ forkBotsDirectory: "" })}
            />
          ) : null
        }
        control={
          <Input
            key={`${scopeKey}:${mixed}:${settings.forkBotsDirectory}`}
            aria-label={gt`Bots directory`}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mixed ? gt`Mixed` : gt({ context: "bots directory is unset" })`Off`}
            defaultValue={mixed ? "" : settings.forkBotsDirectory}
            onFocus={(event) => {
              draft.current = event.target.value;
            }}
            onChange={(event) => {
              edited.current = true;
              draft.current = resolvePastedPath(draft.current, event.target.value);
              event.target.value = draft.current;
            }}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (edited.current && (mixed || value !== settings.forkBotsDirectory))
                updateSettings({ forkBotsDirectory: value });
              edited.current = false;
            }}
          />
        }
      />
      <ForkBotHubRow
        settingKey="forkBotHubUrl"
        searchId="fork-bot-hub-url"
        label={gt`Hub endpoint`}
        description={gt`Every bot run is posted to this hub's /ingest/run as job t3.bot.<bot>: a start, then a finish with its status and what started it. Leave empty to turn it off.`}
        placeholder="https://example.convex.site"
      />
      <ForkBotHubRow
        settingKey="forkBotHubBearer"
        searchId="fork-bot-hub-bearer"
        label={gt`Hub bearer`}
        description={gt`The token the hub expects, or an op:// reference this machine reads with the 1Password CLI. Prefer the reference: a token here is stored in plain text.`}
        placeholder="op://Vault/Item/credential"
      />
      {scope.kind === "all" ? <ForkBotRowLayoutRow /> : null}
    </SettingsSection>
  );
}

/** A server setting for posting bot runs to the hub, saved when the field loses focus. */
function ForkBotHubRow(props: {
  readonly settingKey: "forkBotHubUrl" | "forkBotHubBearer";
  readonly searchId: "fork-bot-hub-url" | "fork-bot-hub-bearer";
  readonly label: string;
  readonly description: string;
  readonly placeholder: string;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed([props.settingKey]);
  const value = settings[props.settingKey];
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  return (
    <SettingsRow
      {...setting(props.searchId)}
      description={props.description}
      serverScoped
      settingKeys={[props.settingKey]}
      resetAction={
        mixed || value !== "" ? (
          <SettingResetButton
            ariaLabel={gt`Clear ${{ setting: props.label }}`}
            onClick={() => updateSettings({ [props.settingKey]: "" })}
          />
        ) : null
      }
      control={
        <Input
          key={`${scopeKey}:${mixed}:${value}`}
          aria-label={props.label}
          autoCapitalize="none"
          spellCheck={false}
          placeholder={mixed ? gt`Mixed` : props.placeholder}
          defaultValue={mixed ? "" : value}
          onBlur={(event) => {
            const next = event.target.value.trim();
            if (mixed ? next !== "" : next !== value) updateSettings({ [props.settingKey]: next });
          }}
        />
      }
    />
  );
}
