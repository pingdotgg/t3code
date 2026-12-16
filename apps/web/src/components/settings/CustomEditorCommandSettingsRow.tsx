import {
  AuthProvidersManageScope,
  configuredCustomEditorCommand,
  normalizeCustomEditorCommand,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useEnvironmentsWithScope } from "../../state/session";
import { Textarea } from "../ui/textarea";
import { SettingResetButton, SettingsRow, useSettingsControlLock } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const SETTING_KEYS = ["customEditorCommand"] as const;

export function CustomEditorCommandSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const saved = useScopedSettings((settings) => settings.customEditorCommand);
  const mixed = useScopedSettingsMixed(SETTING_KEYS);
  const updateSettings = useUpdateScopedSettings();
  const { connectedEnvironments } = useSettingsScope();
  // The command runs on the host, so the server asks for the providers permission to change it.
  const providerManagers = useEnvironmentsWithScope(
    connectedEnvironments,
    AuthProvidersManageScope,
  );
  const canManageProviders = connectedEnvironments.every((environment) =>
    providerManagers.has(environment.environmentId),
  );
  const managed = canManageProviders
    ? undefined
    : gt`This connection lacks permission to change these settings.`;
  const { reason, writable } = useSettingsControlLock({
    serverScoped: true,
    settingKeys: SETTING_KEYS,
    managed,
  });
  const [draft, setDraft] = useState<string | null>(null);
  // Bumped on every edit, commit and reset so a stale failed save can't clobber newer input.
  const edits = useRef(0);
  const value = draft ?? (mixed ? "" : saved.join("\n"));
  const args = normalizeCustomEditorCommand(value.split("\n"));
  const invalidFirstArgument = args.length > 0 && configuredCustomEditorCommand(args) === undefined;

  const commit = () => {
    if (draft === null) return;
    const failedDraft = draft;
    const generation = ++edits.current;
    setDraft(null);
    if (!mixed && args.join("\n") === saved.join("\n")) return;
    updateSettings(
      { customEditorCommand: args },
      {
        onFailed: () => {
          if (edits.current === generation) setDraft(failedDraft);
        },
      },
    );
  };

  return (
    <SettingsRow
      {...setting("custom-editor-command")}
      serverScoped
      settingKeys={SETTING_KEYS}
      managed={managed}
      description={
        <T>
          Adds Custom command to Open in editor. One argument per line; the first line is the
          program. Use <code>{"{path}"}</code>, <code>{"{line}"}</code>, <code>{"{column}"}</code>{" "}
          and <code>{"{projectRoot}"}</code> for the file being opened.
        </T>
      }
      status={
        reason !== undefined ? (
          reason
        ) : invalidFirstArgument ? (
          <span className="text-destructive-foreground">
            <T>
              The first line must be a program, not a placeholder. Custom command stays hidden until
              it is.
            </T>
          </span>
        ) : null
      }
      resetAction={
        mixed || saved.length > 0 ? (
          <SettingResetButton
            ariaLabel={gt`Reset custom editor command to default`}
            onClick={() => {
              edits.current++;
              setDraft(null);
              updateSettings({ customEditorCommand: [] });
            }}
          />
        ) : null
      }
    >
      <div className="mt-3 max-w-2xl pb-3.5">
        <Textarea
          aria-label={gt`Custom editor command`}
          aria-invalid={invalidFirstArgument || undefined}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          rows={4}
          disabled={!writable}
          value={value}
          placeholder={mixed ? gt({ context: "values differ across targets" })`Mixed` : undefined}
          onChange={(event) => {
            edits.current++;
            setDraft(event.target.value);
          }}
          onBlur={commit}
        />
      </div>
    </SettingsRow>
  );
}
