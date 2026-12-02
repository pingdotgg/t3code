import { useAtomValue } from "@effect/atom-react";
import {
  DESIGN_TOOL_PRESETS,
  DESIGN_TOOL_STATUS,
  PEN_DESIGN_TOOL,
  designToolDescription,
  designToolNextStep,
  designToolStatus,
  penDesignToolInstructions,
  type DesignToolPreset,
} from "@t3tools/client-runtime/design-tools";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { type McpServerConfig, isManagedSettingPath } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { CircleAlertIcon, PlusIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { EnvironmentPresentation } from "../../state/environments";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
} from "./settingsLayout";

export function DesignToolsSettingsPanel() {
  const gt = useGT();
  const { environment, scope } = useSettingsScope();
  const config = environment?.serverConfig;
  return (
    <SettingsPageContainer>
      <SettingsSearchTarget id="design-tools" className="flex flex-col gap-8">
        {environment?.connection.phase === "connected" && config ? (
          <>
            {DESIGN_TOOL_PRESETS.map((preset) => (
              <DesignToolCard
                key={`${environment.environmentId}:${preset.name}`}
                preset={preset}
                environment={environment}
                config={config}
                projectScoped={scope.kind === "project" || scope.kind === "checkout"}
              />
            ))}
            <PenDesignToolCard key={environment.environmentId} environment={environment.label} />
          </>
        ) : (
          <SettingsSection title={gt`Design tools`} hideTitle>
            <SettingsRow title={gt`Select a connected environment.`} />
          </SettingsSection>
        )}
      </SettingsSearchTarget>
    </SettingsPageContainer>
  );
}

function PenDesignToolCard({ environment }: { readonly environment: string }) {
  const gt = useGT();
  const m = useMessages();
  const { setup, nextStep } = penDesignToolInstructions(environment);
  return (
    <SettingsSection title={m(PEN_DESIGN_TOOL.title)}>
      <SettingsRow
        title={m(PEN_DESIGN_TOOL.heading)}
        description={
          <>
            {m(setup)}
            <span className="block">{m(nextStep)}</span>
          </>
        }
        control={
          <Button
            size="xs"
            variant="outline"
            render={<a href={PEN_DESIGN_TOOL.docsUrl} target="_blank" rel="noreferrer" />}
          >
            {gt`Docs`}
          </Button>
        }
      />
    </SettingsSection>
  );
}

function DesignToolCard({
  preset,
  environment,
  config,
  projectScoped,
}: {
  readonly preset: DesignToolPreset;
  readonly environment: EnvironmentPresentation;
  readonly config: NonNullable<EnvironmentPresentation["serverConfig"]>;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = environment;
  const { name, transport } = preset;
  const title = m(preset.title);
  const saved = config.settings.mcpServers[name];
  const status = designToolStatus(saved, transport);
  const canWrite = useAtomValue(
    serverEnvironment.updateDesignTool.permissionAtom(environmentId, { patch: { mcpServers: {} } }),
  );
  const policy = config.managedPolicy;
  const managed = policy && isManagedSettingPath(policy, `mcpServers.${name}`);
  const restriction = projectScoped
    ? gt`Environment-wide setting. Select an environment to change it.`
    : managed
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : !canWrite
        ? gt`This connection lacks permission to manage design tools.`
        : null;
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the pending save's UI response when the card unmounts
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const update = useAtomCommand(serverEnvironment.updateDesignTool, { reportFailure: true });
  const disabled = saving || restriction !== null;

  async function save(next: McpServerConfig | null) {
    if (pending.current || disabled || status === "custom") return;
    const attempt = new AbortController();
    pending.current = attempt;
    setSaving(true);
    const result = await update({
      environmentId,
      input: { name, previous: saved ?? null, patch: { mcpServers: { [name]: next } } },
    });
    pending.current = null;
    if (attempt.signal.aborted) return;
    setSaving(false);
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure" || !Equal.equals(result.value.mcpServers[name] ?? null, next)) {
      toastManager.add({ type: "error", title: gt`Could not save this design tool.` });
    }
  }

  return (
    <SettingsSection title={title}>
      <SettingsRow
        title={m(DESIGN_TOOL_STATUS[status])}
        description={
          <>
            {m(designToolDescription(preset, label, status))}
            {status === "enabled" ? (
              <span className="block">{m(designToolNextStep(preset))}</span>
            ) : null}
          </>
        }
        control={
          status === "custom" ? null : (
            <div className="flex items-center gap-2">
              {restriction ? (
                <SharedTooltipTrigger
                  label={restriction}
                  render={
                    <Button size="icon-xs" variant="ghost-muted" aria-label={restriction}>
                      <CircleAlertIcon aria-hidden />
                    </Button>
                  }
                />
              ) : null}
              {saved ? (
                <>
                  <Switch
                    checked={saved.enabled}
                    disabled={disabled}
                    aria-label={gt`Enable ${{ tool: title }}`}
                    onCheckedChange={(enabled) => void save({ ...saved, enabled })}
                  />
                  <Button
                    size="xs"
                    variant="outline"
                    aria-label={gt`Remove ${{ tool: title }}`}
                    disabled={disabled}
                    onClick={() => void save(null)}
                  >
                    <T>Remove</T>
                  </Button>
                </>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  aria-label={gt`Add ${{ tool: title }}`}
                  disabled={disabled}
                  onClick={() => void save({ enabled: true, transport })}
                >
                  <PlusIcon aria-hidden />
                  <T>Add</T>
                </Button>
              )}
            </div>
          )
        }
      />
    </SettingsSection>
  );
}
