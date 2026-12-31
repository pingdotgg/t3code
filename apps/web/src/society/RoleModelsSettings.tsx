/**
 * Settings > Role models: which provider instance and model each society role runs on, with T3's
 * current default model shown as the fallback every unset role inherits.
 */

import { useState } from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  REASONING_OPTION_IDS,
  SOCIETY_ROLES,
  formatModelSelection,
  getReasoningEffort,
  pickFallbackModel,
  type BridgeProviderModels,
  type ProviderModelInfo,
  type RoleModelSelection,
  type RoleModelsConfig,
  type SocietyRole,
} from "@t3tools/society/protocol";

import { SettingsSection } from "../components/settings/settingsLayout";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { societyActions, useSocietyRefreshOnMount, useSocietyStore } from "./store";
import { Badge, Spinner, cn } from "./ui";

export const SOCIETY_SELECT_CLASS = cn(
  "h-8 min-w-0 cursor-pointer rounded-lg border border-input bg-background px-2 text-sm text-foreground shadow-xs/5 outline-none",
  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
  "disabled:cursor-not-allowed disabled:opacity-64 dark:bg-input/32",
);

const ROLE_LABEL = {
  master: msg("Master"),
  project: msg("Project agent"),
  specialist: msg("Specialist"),
  plan: msg("Plan chat"),
  compactor: msg("Memory compactor"),
} satisfies Record<SocietyRole, string>;

const ROLE_DESCRIPTION = {
  master: msg("Central cross-project manager"),
  project: msg("Persistent per-project manager"),
  specialist: msg("Task agent spawned in a worktree"),
  plan: msg("Lightweight todo planning chat"),
  compactor: msg("Fast/cheap model for UniiChat memory tree summarization"),
} satisfies Record<SocietyRole, string>;

const MODEL_SEPARATOR = "::";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function encodeModel(providerInstanceId: string, model: string): string {
  return `${providerInstanceId}${MODEL_SEPARATOR}${model}`;
}

function decodeModel(value: string): { providerInstanceId: string; model: string } | null {
  const index = value.indexOf(MODEL_SEPARATOR);
  if (index <= 0) return null;
  const providerInstanceId = value.slice(0, index);
  const model = value.slice(index + MODEL_SEPARATOR.length);
  if (model.length === 0) return null;
  return { providerInstanceId, model };
}

function findProviderModel(
  availableModels: readonly BridgeProviderModels[],
  providerInstanceId: string,
  model: string,
): { provider: BridgeProviderModels; info: ProviderModelInfo } | null {
  const provider = availableModels.find(
    (candidate) => candidate.providerInstanceId === providerInstanceId,
  );
  if (provider === undefined) return null;
  const info = provider.models.find((candidate) => candidate.slug === model);
  if (info === undefined) return null;
  return { provider, info };
}

function modelLabel(info: ProviderModelInfo): string {
  return info.label !== undefined && info.label !== info.slug
    ? `${info.label} (${info.slug})`
    : info.slug;
}

function currentEffort(selection: RoleModelSelection, effortOptionId: string): string {
  return getReasoningEffort(selection.options, effortOptionId) ?? "";
}

function withEffort(
  selection: RoleModelSelection,
  effort: string,
  effortOptionId: string,
): RoleModelSelection {
  const { options: existingOptions, ...rest } = selection;
  const options: Record<string, unknown> = { ...existingOptions };
  for (const key of REASONING_OPTION_IDS) delete options[key];
  delete options[effortOptionId];
  if (effort.length > 0) options[effortOptionId] = effort;
  return Object.keys(options).length > 0 ? { ...rest, options } : rest;
}

export function RoleModelControl({
  value,
  availableModels,
  onChange,
  ariaLabel,
  disabled = false,
}: {
  readonly value: RoleModelSelection | null;
  readonly availableModels: readonly BridgeProviderModels[];
  readonly onChange: (selection: RoleModelSelection | null) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const providers = availableModels.filter((provider) => provider.models.length > 0);
  const selected =
    value === null
      ? null
      : findProviderModel(availableModels, value.providerInstanceId, value.model);
  const encodedValue = value === null ? "" : encodeModel(value.providerInstanceId, value.model);
  const efforts = selected?.info.efforts ?? [];
  const defaultEffort = selected?.info.defaultEffort ?? null;
  const effortOptionId = selected?.info.effortOptionId ?? "effort";
  const effort = value === null ? "" : currentEffort(value, effortOptionId);

  const selectModel = (encoded: string) => {
    if (encoded.length === 0) {
      onChange(null);
      return;
    }
    const decoded = decodeModel(encoded);
    if (decoded === null) return;
    onChange({ providerInstanceId: decoded.providerInstanceId, model: decoded.model });
  };

  return (
    <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
      <select
        aria-label={ariaLabel}
        className={cn(SOCIETY_SELECT_CLASS, "sm:min-w-52")}
        disabled={disabled}
        value={encodedValue}
        onChange={(event) => selectModel(event.target.value)}
      >
        <option value="">{gt`Use base-layer default`}</option>
        {value !== null && selected === null ? (
          <option value={encodedValue}>
            {gt`${{ model: `${value.providerInstanceId}/${value.model}` }} (not listed)`}
          </option>
        ) : null}
        {providers.map((provider) => (
          <optgroup
            key={provider.providerInstanceId}
            label={
              provider.available
                ? provider.displayName
                : gt`${{ provider: provider.displayName }} (unavailable)`
            }
          >
            {provider.models.map((model) => (
              <option key={model.slug} value={encodeModel(provider.providerInstanceId, model.slug)}>
                {modelLabel(model)}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {value !== null && efforts.length > 0 ? (
        <select
          aria-label={gt`Reasoning effort`}
          className={cn(SOCIETY_SELECT_CLASS, "sm:w-40 sm:shrink-0")}
          disabled={disabled}
          value={efforts.includes(effort) ? effort : ""}
          onChange={(event) => onChange(withEffort(value, event.target.value, effortOptionId))}
        >
          <option value="">
            {defaultEffort !== null
              ? gt`Model default (${{ effort: defaultEffort }})`
              : gt`Model default`}
          </option>
          {efforts.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}

export function RoleModelsSettings() {
  const gt = useGT();
  const m = useMessages();
  const store = useSocietyStore();
  useSocietyRefreshOnMount();
  const snapshot = store.snapshot;
  const [savingRole, setSavingRole] = useState<SocietyRole | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const updateRole = (role: SocietyRole, selection: RoleModelSelection | null) => {
    if (savingRole !== null) return;
    setSavingRole(role);
    setError(null);
    setNotice(null);
    const patch: RoleModelsConfig = {};
    patch[role] = selection;
    void societyActions
      .updateRoleModels(patch)
      .then((result) => {
        const failed = result.failedAgents ?? [];
        if (failed.length > 0) {
          setError(failed.map((entry) => `${entry.agent}: ${entry.error}`).join("; "));
        }
        const busy = result.busyAgents ?? [];
        if (busy.length > 0) {
          setNotice(
            gt`${{ role: m(ROLE_LABEL[role]) }} saved. Busy agents (${{ agents: busy.join(", ") }}) were left untouched until idle.`,
          );
        } else {
          setNotice(gt`${{ role: m(ROLE_LABEL[role]) }} saved.`);
        }
      })
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setSavingRole(null));
  };

  const availableModels = snapshot?.availableModels ?? [];
  const roleModels = snapshot?.roleModels ?? {};
  const defaultModel = snapshot?.defaultModel ?? null;
  const autoFallbackModel = defaultModel === null ? pickFallbackModel(availableModels) : null;
  const defaultModelLabel =
    defaultModel !== null
      ? formatModelSelection(defaultModel)
      : autoFallbackModel !== null
        ? gt`Not explicitly set (auto: ${{ model: formatModelSelection(autoFallbackModel) }})`
        : gt`Not explicitly set`;

  return (
    <div
      className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
      data-settings-page-scroll
    >
      <WorkspacePageContainer width="readable" className="gap-8">
        <SettingsSection
          title={gt`Role models`}
          description={gt`Which model each society role runs on. A role left on the base-layer default follows base-layer's current default model.`}
        >
          <div className="flex flex-col gap-1 px-3 py-3 sm:px-4">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">{gt`base-layer default model`}</span>
              <code className="rounded-md bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground">
                {defaultModelLabel}
              </code>
            </div>
            <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
              {gt`Every role set to "Use base-layer default" runs on this model.`}
            </p>
          </div>
          {snapshot === null ? (
            <div className="px-3 py-3 sm:px-4">
              {store.error !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {gt`Could not load the role models: ${{ error: store.error }}`}
                </p>
              ) : (
                <p
                  role="status"
                  className="inline-flex items-center gap-2 text-sm text-muted-foreground"
                >
                  <Spinner size="sm" tone="muted" aria-hidden />
                  {gt`Loading models…`}
                </p>
              )}
            </div>
          ) : (
            SOCIETY_ROLES.map((role) => {
              const selection = roleModels[role] ?? null;
              const saving = savingRole === role;
              return (
                <div
                  key={role}
                  className="@container/role-row flex flex-col gap-3 px-3 py-3 sm:px-4 @min-[32rem]/role-row:grid @min-[32rem]/role-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/role-row:items-center @min-[32rem]/role-row:gap-8"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-medium text-foreground">{m(ROLE_LABEL[role])}</h3>
                      <Badge variant="outline" size="sm">
                        {role}
                      </Badge>
                      {saving ? <Spinner size="sm" tone="muted" aria-hidden /> : null}
                    </div>
                    <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
                      {m(ROLE_DESCRIPTION[role])}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {selection === null
                        ? defaultModel !== null
                          ? gt`Using the base-layer default (${{ model: formatModelSelection(defaultModel) }})`
                          : autoFallbackModel !== null
                            ? gt`Using the base-layer default (auto: ${{ model: formatModelSelection(autoFallbackModel) }})`
                            : gt`Using the base-layer default`
                        : gt`Running on ${{ model: formatModelSelection(selection) }}`}
                    </p>
                  </div>
                  <div className="w-full min-w-0 @min-[32rem]/role-row:w-auto">
                    <RoleModelControl
                      value={selection}
                      availableModels={availableModels}
                      onChange={(next) => updateRole(role, next)}
                      ariaLabel={gt`${{ role: m(ROLE_LABEL[role]) }} model`}
                      disabled={savingRole !== null}
                    />
                  </div>
                </div>
              );
            })
          )}
        </SettingsSection>
        {notice !== null ? (
          <p role="status" className="px-3 text-xs text-muted-foreground sm:px-4">
            {notice}
          </p>
        ) : null}
        {error !== null ? (
          <p role="alert" className="px-3 text-xs text-destructive sm:px-4">
            {error}
          </p>
        ) : null}
      </WorkspacePageContainer>
    </div>
  );
}
