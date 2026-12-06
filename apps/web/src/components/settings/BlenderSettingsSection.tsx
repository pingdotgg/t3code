import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  BLENDER_MINIMUM_VERSION_LABEL,
  type BlenderStatus,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Switch } from "../ui/switch";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

type Gt = ReturnType<typeof useGT>;

/** What the row says about Blender on its environment; `warning` reads in amber. */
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
              text: gt`Blender not found. Needs ${{ minimum: BLENDER_MINIMUM_VERSION_LABEL }} LTS or newer.`,
              warning: true,
            };
      }
      return {
        text:
          status.version === undefined
            ? status.executablePath
            : gt`Blender ${{ version: status.version }} · ${{ path: status.executablePath }}`,
        warning: false,
      };
    case "Available":
      return {
        text: gt`Blender ${{ version: status.version }} · ${{ path: status.executablePath }}`,
        warning: false,
      };
    case "NotFound":
      return status.source === "override"
        ? { text: gt`No Blender at the override path.`, warning: true }
        : {
            text: gt`Blender not found. Needs ${{ minimum: BLENDER_MINIMUM_VERSION_LABEL }} LTS or newer.`,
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

/** One row per environment: Blender runs on the machine that owns the workspace. */
export function BlenderSettingsSection() {
  const gt = useGT();
  const { scope, connectedEnvironments } = useSettingsScope();
  const searchableSetting = useSearchableSetting();
  if (scope.kind === "project" || scope.kind === "checkout") return null;
  if (connectedEnvironments.length === 0) return null;
  return (
    <SettingsSection id="blender" title={gt`Blender`}>
      <div {...searchableSetting("blender-previews")}>
        {connectedEnvironments.map((environment) => (
          <BlenderEnvironmentRow
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environment.label}
            settings={environment.serverConfig?.settings.blender ?? null}
          />
        ))}
      </div>
    </SettingsSection>
  );
}

function BlenderEnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: { readonly enabled: boolean; readonly executablePath: string } | null;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const primary = usePrimaryEnvironmentId() === environmentId;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canChooseExecutable = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const status = useEnvironmentQuery(serverEnvironment.blenderStatus({ environmentId, input: {} }));
  const detect = useAtomCommand(serverEnvironment.blenderDetect, { reportFailure: false });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [showOverride, setShowOverride] = useState(false);
  const [detecting, setDetecting] = useState(false);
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
  const redetect = async () => {
    setDetecting(true);
    await detect({ environmentId, input: { refresh: true } }).finally(() => setDetecting(false));
    status.refresh();
  };

  const described = blenderStatusText(status.data, override, gt);
  const missing =
    status.data !== null &&
    (status.data._tag === "NotFound" ||
      (status.data._tag === "Disabled" && status.data.executablePath === undefined));
  const overrideShown = enabled || showOverride || override.length > 0;
  const environment = props.label;
  const lacking = gt`This connection lacks permission to change settings on ${{ environment }}.`;
  return (
    <SettingsRow
      title={
        <span className="flex items-baseline gap-2">
          {props.label}
          {primary ? (
            <span className="text-xs font-normal text-muted-foreground">{gt`This environment`}</span>
          ) : null}
        </span>
      }
      description={
        described === null ? (
          (status.error ?? gt`Checking for Blender…`)
        ) : (
          <span className={described.warning ? "text-warning-foreground" : undefined}>
            {described.text}
          </span>
        )
      }
      control={
        <div className="flex items-center gap-2">
          {missing && !overrideShown && canChooseExecutable ? (
            <Button size="xs" variant="outline" onClick={() => setShowOverride(true)}>
              {gt({ context: "button, shows the Blender executable path field" })`Set path`}
            </Button>
          ) : null}
          <Switch
            checked={enabled}
            disabled={!canWrite || (!enabled && missing && override.length === 0)}
            title={canWrite ? undefined : lacking}
            onCheckedChange={(checked) => save({ enabled: Boolean(checked) })}
            aria-label={gt`Blender previews on ${{ environment }}`}
          />
        </div>
      }
    >
      {overrideShown ? (
        <div className="mt-2.5 mb-1 flex items-center gap-2">
          <div className="w-full max-w-90">
            <DraftInput
              size="sm"
              value={override}
              disabled={!canChooseExecutable}
              placeholder={gt`Executable override: auto-detect`}
              aria-label={gt`Blender executable on ${{ environment }}`}
              onCommit={(next) => {
                if (next.trim() !== override) save({ executablePath: next.trim() });
              }}
            />
          </div>
          {enabled ? (
            <Button
              size="xs"
              variant="outline"
              disabled={detecting}
              onClick={() => void redetect()}
            >
              {gt({ context: "button, looks for Blender again" })`Detect`}
            </Button>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
