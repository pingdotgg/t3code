import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { resolveSpotlightExclusionControlState } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId, SpotlightExclusionStatus } from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { resolveApplicationTransferEnvironment } from "./ConfigurationSettings";
import { isConnectedWithConfig } from "./scopedSettings";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";

interface ConfirmedSpotlightStatus {
  readonly environmentId: EnvironmentId;
  readonly baseToken: number;
  readonly status: SpotlightExclusionStatus;
}

export function SpotlightExclusionSettings() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const { scope, search } = useSettingsScope();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironments = environments.filter(isConnectedWithConfig);
  const environment = resolveApplicationTransferEnvironment(
    connectedEnvironments,
    search?.machine,
    scope,
    primaryEnvironmentId,
  );
  const supported = environment?.serverConfig?.environment.capabilities.spotlightExclusion === true;
  const environmentId = supported && environment ? environment.environmentId : null;

  const query = useEnvironmentQuery(
    environmentId ? serverEnvironment.spotlightExclusion({ environmentId, input: {} }) : null,
    messages,
  );
  const canWrite = useAtomValue(
    serverEnvironment.setSpotlightExclusion.permissionAtom(environmentId),
  );
  const setSpotlightExclusion = useAtomCommand(serverEnvironment.setSpotlightExclusion, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [confirmed, setConfirmed] = useState<ConfirmedSpotlightStatus | null>(null);

  if (!supported || environmentId === null) return null;

  const controlState = resolveSpotlightExclusionControlState({
    environmentId,
    queryData: query.data,
    queryError: query.error,
    queryToken: query.dataUpdatedAt,
    confirmed,
    saving,
    canWrite,
  });

  const description =
    controlState.mode === "error" ? (
      <T>Could not check macOS Spotlight Search Privacy status.</T>
    ) : controlState.mode === "loading" ? (
      <T>
        Prevent macOS Spotlight from indexing the T3 data directory. Recommended because this folder
        changes frequently with databases, logs, and worktrees.
      </T>
    ) : controlState.mode === "unavailable" ? (
      <T>
        Automatic Spotlight exclusion is unavailable on this macOS version. Exclude{" "}
        <code className="font-mono text-xs">
          <Var>{controlState.status.directory}</Var>
        </code>{" "}
        manually in System Settings → Spotlight → Search Privacy.
      </T>
    ) : controlState.mode === "inherited" ? (
      <T>
        Already excluded from macOS Spotlight via parent folder{" "}
        <code className="font-mono text-xs">
          <Var>{controlState.status.excludedByParent}</Var>
        </code>{" "}
        in System Settings.
      </T>
    ) : (
      <T>
        Prevent macOS Spotlight from indexing{" "}
        <code className="font-mono text-xs">
          <Var>{controlState.status.directory}</Var>
        </code>
        . Recommended because this folder changes frequently with databases, logs, and worktrees.
      </T>
    );

  const handleCheckedChange = async (nextChecked: boolean) => {
    if (controlState.mode !== "ready" || controlState.disabled) return;
    const baseToken = query.dataUpdatedAt;
    setSaving(true);
    const result = await setSpotlightExclusion({
      environmentId,
      input: { excluded: nextChecked },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setConfirmed({ environmentId, baseToken, status: result.value });
      return;
    }
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not update Spotlight exclusion")),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : m(msg("Something went wrong.")),
      }),
    );
  };

  return (
    <SettingsSection id="system" title={gt({ context: "settings section heading" })`System`}>
      <SettingsRow
        {...setting("spotlight-exclusion")}
        description={description}
        status={controlState.mode === "error" ? controlState.error : null}
        control={
          controlState.mode === "error" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={query.isPending}
              onClick={() => query.refresh()}
            >
              {gt`Retry`}
            </Button>
          ) : (
            <Switch
              checked={controlState.checked}
              disabled={controlState.disabled}
              onCheckedChange={(next) => {
                void handleCheckedChange(Boolean(next));
              }}
              aria-label={gt`Exclude .t3 from Spotlight`}
            />
          )
        }
      />
    </SettingsSection>
  );
}
