import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  BLENDER_MINIMUM_VERSION_LABEL,
  type BlenderStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

type Gt = ReturnType<typeof useGT>;

/** What a row says about Blender on its environment; `warning` reads in amber. */
function blenderStatusText(
  status: BlenderStatus | null,
  override: string,
  gt: Gt,
): { readonly text: string; readonly warning: boolean } | null {
  if (status === null) return null;
  switch (status._tag) {
    case "Disabled":
      if (status.executablePath === undefined) {
        return override
          ? { text: gt`No Blender at the override path.`, warning: true }
          : {
              text: gt`Not found. Needs ${{ minimum: BLENDER_MINIMUM_VERSION_LABEL }} LTS or newer.`,
              warning: true,
            };
      }
      return {
        text:
          status.version === undefined
            ? status.executablePath
            : `${status.version} · ${status.executablePath}`,
        warning: false,
      };
    case "Available":
      return { text: `${status.version} · ${status.executablePath}`, warning: false };
    case "NotFound":
      return status.source === "override"
        ? { text: gt`No Blender at the override path.`, warning: true }
        : {
            text: gt`Not found. Needs ${{ minimum: BLENDER_MINIMUM_VERSION_LABEL }} LTS or newer.`,
            warning: true,
          };
    case "Unsupported":
      return {
        text: gt`Blender ${{ version: status.version }} is too old. Needs ${{ minimum: status.minimumVersion }} LTS or newer.`,
        warning: true,
      };
    case "ProbeFailed": {
      const path = status.executablePath;
      switch (status.reason) {
        case "spawn-failed":
          return { text: gt`${{ path }} could not be started.`, warning: true };
        case "timed-out":
          return { text: gt`${{ path }} did not answer in time.`, warning: true };
        case "nonzero-exit":
          return {
            text: gt`${{ path }} exited with code ${{ code: status.exitCode ?? "?" }}.`,
            warning: true,
          };
        case "unrecognized-output":
          return { text: gt`${{ path }} did not report a Blender version.`, warning: true };
      }
    }
  }
}

/** One row per connected environment: Blender runs on the machine that owns the workspace. */
export function BlenderSettingsSection() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Blender`}>
        {connected.map((environment) => (
          <BlenderEnvironmentRow
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environment.label}
            settings={environment.serverConfig?.settings.blender ?? null}
          />
        ))}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Preview workspace .blend files and render their camera. Blender ${{ minimum: BLENDER_MINIMUM_VERSION_LABEL }} LTS or newer runs on each environment that turns this on.`}
      </Text>
    </View>
  );
}

function BlenderEnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: { readonly enabled: boolean; readonly executablePath: string } | null;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canChooseExecutable = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const status = useEnvironmentQuery(serverEnvironment.blenderStatus({ environmentId, input: {} }));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "Blender settings update",
    reportFailure: true,
  });
  const [showOverride, setShowOverride] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const enabled = props.settings?.enabled ?? false;
  const override = props.settings?.executablePath ?? "";

  const refreshStatus = useEffectEvent(() => status.refresh());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the environment's Blender status follows its saved setting, which any client may change
  useEffect(() => {
    refreshStatus();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed toggle or override changes what the probe finds
  }, [enabled, override]);

  const save = (patch: { enabled?: boolean; executablePath?: string }) =>
    void updateSettings({ environmentId, input: { patch: { blender: patch } } });
  const described = blenderStatusText(status.data, override, gt);
  const missing =
    status.data !== null &&
    (status.data._tag === "NotFound" ||
      (status.data._tag === "Disabled" && status.data.executablePath === undefined));
  const overrideShown = enabled || showOverride || override.length > 0;
  const environment = props.label;
  return (
    <View className={cn("gap-2.5 px-4 py-3", !canWrite && "opacity-45")}>
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" className="text-foreground">
            {props.label}
          </Text>
          <Text
            textRole="footnote"
            className={described?.warning ? "text-warning-foreground" : "text-foreground-muted"}
          >
            {described?.text ?? status.error ?? gt`Checking for Blender…`}
          </Text>
        </View>
        {missing && !overrideShown && canChooseExecutable ? (
          <Pressable accessibilityRole="button" onPress={() => setShowOverride(true)}>
            <Text className="text-sm font-medium text-primary">
              {gt({ context: "button, shows the Blender executable path field" })`Set path`}
            </Text>
          </Pressable>
        ) : (
          <ThemedSwitch
            accessibilityLabel={gt`Blender previews on ${{ environment }}`}
            disabled={!canWrite || (!enabled && missing && override.length === 0)}
            value={enabled}
            onValueChange={(value) => save({ enabled: value })}
          />
        )}
      </View>
      {overrideShown ? (
        <AppTextInput
          accessibilityLabel={gt`Blender executable on ${{ environment }}`}
          value={draft ?? override}
          onChangeText={setDraft}
          placeholder={gt`Executable override: auto-detect`}
          editable={canChooseExecutable}
          autoCapitalize="none"
          autoCorrect={false}
          className="h-10 rounded-[10px] border border-input-border bg-input px-3 text-sm text-foreground"
          onEndEditing={() => {
            if (draft !== null && draft.trim() !== override) save({ executablePath: draft.trim() });
            setDraft(null);
          }}
        />
      ) : null}
    </View>
  );
}
