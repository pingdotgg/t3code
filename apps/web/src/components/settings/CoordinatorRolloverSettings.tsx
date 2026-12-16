import {
  DEFAULT_COORDINATOR_ROLLOVER_SETTINGS,
  type CoordinatorRolloverSettings,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react";

import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const SOFT_THRESHOLD_OPTIONS = [30_000, 60_000, 100_000, 150_000, 200_000] as const;
const HARD_RATIO_OPTIONS = [0.6, 0.75, 0.85, 0.9] as const;
const RECENT_TURNS_OPTIONS = [2, 4, 6, 8] as const;
const TTL_MINUTE_OPTIONS = [3, 5, 10, 15, 30, 60] as const;
const AUTO_SUMMARY_MODEL_VALUE = "__auto__";

function encodeModelChoice(selection: ModelSelection): string {
  return `${selection.instanceId}::${selection.model}`;
}

export function CoordinatorRolloverSettingsSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, target, connectedEnvironments } = useSettingsScope();
  const hasServerTargets = connectedEnvironments.length > 0;
  const mixed = useScopedSettingsMixed(["coordinatorRollover"]);
  const providersByEnvironment = useEnvironmentProviders();
  const serverProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(
    serverProviders.filter((provider) => provider.supportsTextGeneration !== false),
    settings,
    target?.projectId ?? null,
  ).filter((entry) => entry.enabled && entry.isAvailable);

  const rollover: CoordinatorRolloverSettings =
    settings.coordinatorRollover ?? DEFAULT_COORDINATOR_ROLLOVER_SETTINGS;
  const isDirty = !Equal.equals(rollover, DEFAULT_COORDINATOR_ROLLOVER_SETTINGS);

  const updateRollover = (next: CoordinatorRolloverSettings) => {
    updateSettings({ coordinatorRollover: next });
  };

  const summaryModelOptions: Array<{
    readonly value: string;
    readonly label: string;
    readonly selection: ModelSelection;
  }> = [];
  for (const entry of entries) {
    for (const model of entry.snapshot.models) {
      if (model.supportsTextGeneration === false) continue;
      const selection: ModelSelection = { instanceId: entry.instanceId, model: model.slug };
      summaryModelOptions.push({
        value: encodeModelChoice(selection),
        label: `${entry.displayName}: ${model.name || model.slug}`,
        selection,
      });
    }
  }
  const currentSummaryChoice =
    rollover.summaryModelSelection === null
      ? AUTO_SUMMARY_MODEL_VALUE
      : encodeModelChoice(rollover.summaryModelSelection);
  const currentSummaryLabel =
    rollover.summaryModelSelection === null
      ? gt`Automatic (cheapest available)`
      : (summaryModelOptions.find((opt) => opt.value === currentSummaryChoice)?.label ??
        `${rollover.summaryModelSelection.instanceId}: ${rollover.summaryModelSelection.model}`);

  return (
    <SettingsSection id="coordinator-rollover-section" title={gt`Coordinator rolling sessions`}>
      <SettingsRow
        serverScoped
        settingKeys={["coordinatorRollover"]}
        mixed={mixed}
        {...setting("coordinator-rollover")}
        description={gt`Keep long-lived Coordinator threads fast and affordable: asynchronously update a rolling handoff summary with a cheap model, then start a fresh underlying session when the prompt cache goes cold above threshold (or near context limit) while keeping full UI history and running workers.`}
        resetAction={
          isDirty ? (
            <SettingResetButton
              ariaLabel={gt`Reset Coordinator rolling sessions to default`}
              onClick={() => updateRollover(DEFAULT_COORDINATOR_ROLLOVER_SETTINGS)}
            />
          ) : null
        }
        control={
          <Switch
            checked={rollover.enabled}
            disabled={!hasServerTargets}
            onCheckedChange={(checked) =>
              updateRollover({ ...rollover, enabled: Boolean(checked) })
            }
            aria-label={gt`Enable Coordinator rolling sessions`}
          />
        }
      />

      {rollover.enabled ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["coordinatorRollover"]}
            title={gt`Cold-cache rollover threshold`}
            description={gt`Roll over to a fresh session on the next message when the prompt cache has expired and context exceeds this token count.`}
            control={
              <Select
                value={String(rollover.softThresholdTokens)}
                disabled={!hasServerTargets}
                onValueChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isFinite(parsed) && parsed >= 5_000) {
                    updateRollover({ ...rollover, softThresholdTokens: Math.round(parsed) });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full @min-[32rem]/settings-row:w-44">
                  <SelectValue>
                    {gt`${{ count: Math.round(rollover.softThresholdTokens / 1_000) }}k tokens`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {SOFT_THRESHOLD_OPTIONS.map((tokens) => (
                    <SelectItem key={tokens} value={String(tokens)}>
                      {gt`${{ count: tokens / 1_000 }}k tokens`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["coordinatorRollover"]}
            title={gt`Hard context limit`}
            description={gt`Roll over regardless of cache warmth once context reaches this percentage of the model's window.`}
            control={
              <Select
                value={String(rollover.hardThresholdRatio)}
                disabled={!hasServerTargets}
                onValueChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isFinite(parsed) && parsed >= 0.4 && parsed <= 0.95) {
                    updateRollover({ ...rollover, hardThresholdRatio: parsed });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full @min-[32rem]/settings-row:w-44">
                  <SelectValue>{`${Math.round(rollover.hardThresholdRatio * 100)}%`}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {HARD_RATIO_OPTIONS.map((ratio) => (
                    <SelectItem key={ratio} value={String(ratio)}>
                      {`${Math.round(ratio * 100)}%`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["coordinatorRollover"]}
            title={gt`Recent turns kept verbatim`}
            description={gt`Number of recent user and Coordinator turn pairs carried verbatim into each fresh session alongside the rolling summary.`}
            control={
              <Select
                value={String(rollover.recentTurnsToKeep)}
                disabled={!hasServerTargets}
                onValueChange={(value) => {
                  const parsed = Number(value);
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 20) {
                    updateRollover({ ...rollover, recentTurnsToKeep: Math.round(parsed) });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full @min-[32rem]/settings-row:w-44">
                  <SelectValue>{gt`${{ count: rollover.recentTurnsToKeep }} turns`}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {RECENT_TURNS_OPTIONS.map((turns) => (
                    <SelectItem key={turns} value={String(turns)}>
                      {gt`${{ count: turns }} turns`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["coordinatorRollover"]}
            title={gt`Rolling summary model`}
            description={gt`Cheap background model used after each Coordinator reply to update the handoff summary and extract durable project memories.`}
            control={
              <Select
                value={currentSummaryChoice}
                disabled={!hasServerTargets}
                onValueChange={(value) => {
                  if (value === AUTO_SUMMARY_MODEL_VALUE) {
                    updateRollover({ ...rollover, summaryModelSelection: null });
                    return;
                  }
                  const matched = summaryModelOptions.find((opt) => opt.value === value);
                  if (matched) {
                    updateRollover({ ...rollover, summaryModelSelection: matched.selection });
                  }
                }}
              >
                <SelectTrigger size="sm" className="w-full @min-[32rem]/settings-row:w-56">
                  <SelectValue>{currentSummaryLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem value={AUTO_SUMMARY_MODEL_VALUE}>
                    <T>Automatic (cheapest available)</T>
                  </SelectItem>
                  {summaryModelOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />

          <SettingsRow
            serverScoped
            settingKeys={["coordinatorRollover"]}
            title={gt`Prompt cache TTL assumptions`}
            description={gt`Claude reads exact cache expiry from the API. For Antigravity and Codex, configure how many idle minutes mark the cache as cold.`}
            control={
              <div className="flex flex-wrap items-center justify-end gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Antigravity</span>
                  <Select
                    value={String(rollover.cacheTtlMinutes.antigravity)}
                    disabled={!hasServerTargets}
                    onValueChange={(value) => {
                      const parsed = Number(value);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        updateRollover({
                          ...rollover,
                          cacheTtlMinutes: {
                            ...rollover.cacheTtlMinutes,
                            antigravity: Math.round(parsed),
                          },
                        });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" className="w-20 min-w-20!">
                      <SelectValue>{`${rollover.cacheTtlMinutes.antigravity}m`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {TTL_MINUTE_OPTIONS.map((minutes) => (
                        <SelectItem key={minutes} value={String(minutes)}>
                          {`${minutes}m`}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Codex</span>
                  <Select
                    value={String(rollover.cacheTtlMinutes.codex)}
                    disabled={!hasServerTargets}
                    onValueChange={(value) => {
                      const parsed = Number(value);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        updateRollover({
                          ...rollover,
                          cacheTtlMinutes: {
                            ...rollover.cacheTtlMinutes,
                            codex: Math.round(parsed),
                          },
                        });
                      }
                    }}
                  >
                    <SelectTrigger size="sm" className="w-20 min-w-20!">
                      <SelectValue>{`${rollover.cacheTtlMinutes.codex}m`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {TTL_MINUTE_OPTIONS.map((minutes) => (
                        <SelectItem key={minutes} value={String(minutes)}>
                          {`${minutes}m`}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
