/**
 * Settings > Role models: which provider instance and model each society role runs on, with T3's
 * current default model shown as the fallback every unset role inherits.
 */

import { useState } from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  SOCIETY_ROLES,
  formatModelSelection,
  type BridgeProviderModels,
  type ProviderModelInfo,
  type RoleModelSelection,
  type RoleModelsConfig,
  type SocietyRole,
} from "@t3tools/society/protocol";

import { SettingsSection } from "../components/settings/settingsLayout";
import { WorkspacePageContainer } from "../components/WorkspacePageContainer";
import { societyActions, useSocietyStore } from "./store";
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

function currentEffort(selection: RoleModelSelection): string {
  const effort = selection.options?.["effort"];
  return typeof effort === "string" ? effort : "";
}

function withEffort(selection: RoleModelSelection, effort: string): RoleModelSelection {
  const { options: existingOptions, ...rest } = selection;
  const options: Record<string, unknown> = { ...existingOptions };
  if (effort.length > 0) options["effort"] = effort;
  else delete options["effort"];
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
  const effort = value === null ? "" : currentEffort(value);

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
        <option value="">{gt`Use T3 default`}</option>
        {value !== null && selected === null ? (
          <option value={encodedValue}>
            {gt`${{ model: `${value.providerInstanceId}/${value.model}` }} (not listed)`}
          </option>
        ) : null}
        {providers.map((provider) => (
          <optgroup key={provider.providerInstanceId} label={provider.displayName}>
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
          onChange={(event) => onChange(withEffort(value, event.target.value))}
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
      .then(() => setNotice(gt`${{ role: m(ROLE_LABEL[role]) }} saved.`))
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setSavingRole(null));
  };

  const availableModels = snapshot?.availableModels ?? [];
  const roleModels = snapshot?.roleModels ?? {};
  const defaultModel = snapshot?.defaultModel ?? null;

  return (
    <div
      className="topbar-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto"
      data-settings-page-scroll
    >
      <WorkspacePageContainer width="readable" className="gap-8">
        <SettingsSection
          title={gt`Role models`}
          description={gt`Which model each society role runs on. A role left on the T3 default follows T3's current default model.`}
        >
          <div className="flex flex-col gap-1 px-3 py-3 sm:px-4">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">{gt`T3 default model`}</span>
              <code className="rounded-md bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground">
                {formatModelSelection(defaultModel)}
              </code>
            </div>
            <p className="max-w-2xl text-pretty text-xs leading-normal text-muted-foreground">
              {gt`Every role set to "Use T3 default" runs on this model.`}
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
                        ? gt`Using the T3 default (${{ model: formatModelSelection(defaultModel) }})`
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
