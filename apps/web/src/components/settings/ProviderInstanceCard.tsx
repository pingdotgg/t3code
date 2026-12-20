import { ProviderModelChecks } from "./ProviderModelChecks";
import { codexConnectionMode, CODEX_BYOK_ENVIRONMENT_NAMES } from "@t3tools/shared/codexByok";
import { CodexRuntimeSourceRow, ProviderConnectionModeRow } from "./CodexConnectionSettings";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { Spinner } from "~/components/ui/spinner";

import {
  AlertTriangleIcon,
  CheckIcon,
  ArrowUpCircleIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GripVerticalIcon,
  LayersIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
  LockIcon,
  LockOpenIcon,
} from "lucide-react";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import type { useSortable } from "@dnd-kit/sortable";
import { Fragment, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  isProviderDriverKind,
  isRetiredProviderDriver,
  resolveProviderInstanceEnabled,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type AcpRegistryUrlAuthAction,
  type EnvironmentId,
  type ProjectId,
  type SecretReference,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";

import {
  type CustomModelDefinition,
  readCustomModelEntries,
  toCustomModelSetting,
} from "@t3tools/shared/model";
import { cn } from "../../lib/utils";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import { normalizeProviderAccentColor } from "../../providerInstances";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { SecretSourceInput, type SecretSource } from "./SecretSourceInput";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { ManagedControl, ManagedNotice } from "../ManagedPolicy";
import { managedInstanceLocks, useManagedPolicy } from "../../state/managedPolicy";
import { disallowedProviderMessage, isManagedDriverAllowed } from "@t3tools/contracts";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type {
  ProviderClientDefinition,
  ProviderEnvironmentField,
} from "@t3tools/provider-core/client";
import {
  deriveProviderSettingsFields,
  ProviderSettingsForm,
  reconcileRowsDraft,
  seedRowsDraft,
} from "./ProviderSettingsForm";
import { ProviderModelsSection } from "./ProviderModelsSection";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderUsageBadge } from "../chat/ProviderWeeklyUsage";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { PROVIDER_PRESENTATION } from "../usage/usageProviders";
import { UsageAccessReads } from "../usage/UsageAccessReads";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { AcpSessionManagementSection } from "./AcpSessionManagementSection";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { readCodexSetupMode } from "./CodexSetupSection.logic";
import {
  type CustomModelSave,
  customModelsKey,
  pendingCustomModelSaves,
  settleCustomModelSave,
} from "./customModelSaves.logic";
import { getProviderRestartNotice } from "../ProviderUpdateLaunchNotification.logic";
import {
  getProviderReinstallCommand,
  getProviderVersionAdvisoryPresentation,
  PROVIDER_STATUS_STYLES,
  getProviderStatusKey,
  getProviderSummary,
  getProviderVersionLabel,
  providerAuthLabel,
} from "./providerStatus";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function ProviderStatusDiagnostic({
  detail,
  children,
}: {
  detail: string | null;
  children: ReactElement;
}) {
  if (!detail) return children;
  return <SharedTooltipTrigger render={children} label={detail} />;
}

const ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER = "VARIABLE_NAME";

let environmentVariableDraftId = 0;
const DRAFT_ROW_ID_PREFIX = "provider-env-";
const nextEnvironmentVariableDraftId = () =>
  `${DRAFT_ROW_ID_PREFIX}${environmentVariableDraftId++}`;

type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: ProviderInstanceEnvironmentVariable["value"];
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

let savedEnvironmentVariableRowId = 0;

function makeEnvironmentDraftRow(
  variable: ProviderInstanceEnvironmentVariable,
  id: string,
): EnvironmentDraftRow {
  return {
    id,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
  };
}

// A blank row is skipped; any other row with a bad name, or a saved secret with no name, holds back every edit.
function environmentRowBlocksPublish(row: EnvironmentDraftRow): boolean {
  const name = row.name.trim();
  if (ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) return false;
  return (
    name.length > 0 || row.value !== "" || row.sensitive !== true || row.valueRedacted === true
  );
}

// A reseed gives each variable the id of the next unclaimed row with its current name, so another
// tab's edit neither remounts a row mid-typing nor hands its typed value to another variable.
function toEnvironmentDraftRows(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  previousRows: ReadonlyArray<EnvironmentDraftRow> = [],
) {
  const unclaimed = [...previousRows];
  return environment.map((variable) => {
    const match = unclaimed.findIndex((row) => row.name === variable.name);
    const [previous] = match < 0 ? [] : unclaimed.splice(match, 1);
    return makeEnvironmentDraftRow(
      variable,
      previous?.id ?? `saved-env-${savedEnvironmentVariableRowId++}`,
    );
  });
}

function environmentValuesEqual(
  left: ProviderInstanceEnvironmentVariable["value"],
  right: ProviderInstanceEnvironmentVariable["value"],
): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.provider === right.provider && left.reference === right.reference;
}

function providerEnvironmentsEqual(
  left: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  right: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): boolean {
  return (
    left.length === right.length &&
    left.every((variable, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        variable.name === other.name &&
        environmentValuesEqual(variable.value, other.value) &&
        variable.sensitive === other.sensitive &&
        variable.valueRedacted === other.valueRedacted
      );
    })
  );
}

function readConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Preserve explicit empty arrays/objects; clearing a custom list differs from selecting driver defaults. */
function nextConfigBlobWithValue(
  config: unknown,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};
  base[key] = value;
  return base;
}

function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly includeCustomModels?: boolean;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    Arr.filterMap(input.liveModels ?? [], (model) =>
      model.isCustom ? Result.succeed([model.slug, model] as const) : Result.failVoid,
    ),
  );
  const overrides = new Map(input.customModels.map((entry) => [entry.slug, entry]));
  const serverModels = (input.liveModels?.filter((model) => !model.isCustom) ?? []).map((model) => {
    const override = overrides.get(model.slug);
    return override
      ? {
          ...model,
          name: override.name === override.slug ? model.name : override.name,
          capabilities: override.capabilities ?? model.capabilities,
        }
      : model;
  });
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  if (input.includeCustomModels === false) return serverModels;
  const customModels = input.customModels.flatMap((entry) =>
    serverSlugs.has(entry.slug)
      ? []
      : [
          {
            slug: entry.slug,
            name: entry.name,
            isCustom: true,
            capabilities:
              entry.capabilities ?? liveCustomModelsBySlug.get(entry.slug)?.capabilities ?? null,
          },
        ],
  );
  return [...serverModels, ...customModels];
}

function ProviderAuthEmail(props: { readonly email: string | undefined }) {
  const gt = useGT();
  const email = props.email?.trim();
  if (!email) return null;

  return (
    <RedactedSensitiveText
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

function readProviderEnvironmentVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  name: string,
): ProviderInstanceEnvironmentVariable | undefined {
  return environment?.find((variable) => variable.name === name);
}

function providerEnvironmentWithoutNames(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  names: ReadonlySet<string>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  return (environment ?? []).filter((variable) => !names.has(variable.name));
}

export function nextProviderEnvironmentWithFieldValue(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  field: ProviderEnvironmentField,
  value: string,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const trimmed = value.trim();
  const next: ProviderInstanceEnvironmentVariable[] = [];
  let found = false;

  for (const variable of environment ?? []) {
    if (variable.name !== field.name) {
      next.push(variable);
      continue;
    }
    found = true;
    if (trimmed.length > 0) {
      next.push({
        name: variable.name,
        value: trimmed,
        sensitive: field.sensitive ?? true,
      });
    }
  }

  if (!found && trimmed.length > 0) {
    next.push({
      name: field.name,
      value: trimmed,
      sensitive: field.sensitive ?? true,
    });
  }

  return next;
}

export function nextProviderEnvironmentWithFieldSecret(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  field: ProviderEnvironmentField,
  secret: SecretReference | undefined,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const others = providerEnvironmentWithoutNames(environment, new Set([field.name]));
  return secret === undefined
    ? others
    : [...others, { name: field.name, value: secret, sensitive: true }];
}

function ProviderEnvironmentFieldRow(props: {
  readonly field: ProviderEnvironmentField;
  readonly variable: ProviderInstanceEnvironmentVariable | undefined;
  readonly idPrefix: string;
  readonly onCommit: (field: ProviderEnvironmentField, value: string) => void;
  readonly onSecretChange: (
    field: ProviderEnvironmentField,
    secret: SecretReference | undefined,
  ) => void;
  readonly onRemove: (field: ProviderEnvironmentField) => void;
  readonly managedReason?: string | undefined;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const gt = useGT();
  const inputId = `${props.idPrefix}-environment-${props.field.name}`;
  const value = props.variable?.valueRedacted ? "" : (props.variable?.value ?? "");

  return (
    <SettingsRow
      title={<label htmlFor={inputId}>{props.field.label}</label>}
      description={props.field.description}
      managed={props.managedReason}
      control={
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-72">
          {props.field.sensitive === false ? (
            <DraftInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              autoComplete="off"
              value={typeof value === "string" ? value : ""}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              spellCheck={false}
            />
          ) : (
            <SecretSourceInput
              id={inputId}
              size="sm"
              className="min-w-0 flex-1"
              value={value}
              onCommit={(next) => props.onCommit(props.field, next)}
              placeholder={props.field.placeholder}
              configured={props.variable?.valueRedacted === true}
              spellCheck={false}
              aria-label={props.field.label}
              sources={props.secretSources}
              environmentId={props.environmentId}
              onSecretChange={(secret) => props.onSecretChange(props.field, secret)}
            />
          )}
          {props.variable ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={() => props.onRemove(props.field)}
              aria-label={gt`Clear ${{ field: props.field.label }}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

export function ProviderEnvironmentSection(props: {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  readonly onChange: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => void;
  /** Variables an administrator's policy pins: listed by name, never editable or removable. */
  readonly managed?: { readonly names: ReadonlySet<string>; readonly reason: string } | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly environmentId?: EnvironmentId | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const [storedDraft, setDraft] = useState(() =>
    seedRowsDraft(props.environment, toEnvironmentDraftRows),
  );
  let draft = reconcileRowsDraft(
    storedDraft,
    props.environment,
    providerEnvironmentsEqual,
    (environment) => toEnvironmentDraftRows(environment, storedDraft.rows),
  );
  if (draft.rows !== storedDraft.rows) {
    // Keep rows the server never acknowledged, even across an external reseed.
    const acknowledged = new Set(storedDraft.seen.map((variable) => variable.name));
    const unpublished = storedDraft.rows.filter(
      (row) =>
        row.id.startsWith(DRAFT_ROW_ID_PREFIX) &&
        !acknowledged.has(row.name) &&
        !draft.rows.some((incoming) => incoming.name === row.name),
    );
    if (unpublished.length > 0) draft = { ...draft, rows: [...draft.rows, ...unpublished] };
  }
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;
  const setRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) =>
    setDraft({ ...draft, rows: nextRows });

  const publishRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published: ProviderInstanceEnvironmentVariable[] = [];
    for (const row of nextRows) {
      if (environmentRowBlocksPublish(row)) return;
      const name = row.name.trim();
      if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) continue;
      const { id: _id, ...rest } = row;
      published.push({ ...rest, name });
    }
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: published });
    props.onChange(published);
  };

  const updateVariable = (id: string, patch: Partial<Omit<EnvironmentDraftRow, "id">>) => {
    // A row named like a pinned variable renders as the policy's, with no way to edit or remove it.
    if (patch.name !== undefined && props.managed?.names.has(patch.name)) return;
    const nextRows = rows.map((row) =>
      row.id === id
        ? {
            ...row,
            ...patch,
            ...(patch.value !== undefined ? { valueRedacted: false } : {}),
          }
        : row,
    );
    setRows(nextRows);
    publishRows(nextRows);
  };

  const setVariableSecret = (id: string, secret: SecretReference | undefined) => {
    const nextRows = rows.map((row) => {
      if (row.id !== id) return row;
      const { valueRedacted: _valueRedacted, ...rest } = row;
      return { ...rest, value: secret ?? "" };
    });
    setRows(nextRows);
    publishRows(nextRows);
  };

  const removeVariable = (id: string) => {
    const nextRows = rows.filter((row) => row.id !== id);
    setRows(nextRows);
    publishRows(nextRows);
  };

  const addVariable = () =>
    setRows([
      ...rows,
      {
        id: nextEnvironmentVariableDraftId(),
        name: "",
        value: "",
        sensitive: true,
      },
    ]);

  return (
    <SettingsRow
      title={t("Environment variables")}
      description={t("API keys, base URLs, and other per-instance CLI settings.")}
      control={
        <Button type="button" size="sm" variant="outline" onClick={addVariable}>
          <PlusIcon className="size-3" />
          {t("Add variable")}
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-2 pb-2">
          {rows.map((variable, index) => {
            if (props.managed?.names.has(variable.name)) {
              return (
                <div key={variable.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <code className="min-w-0 truncate text-xs sm:w-44 sm:shrink-0">
                    {variable.name}
                  </code>
                  <span className="text-xs text-muted-foreground">{props.managed.reason}</span>
                </div>
              );
            }
            const nameInput = (
              <DraftInput
                size="sm"
                font="mono"
                className="min-w-0 flex-1"
                value={variable.name}
                onCommit={(name) => updateVariable(variable.id, { name: name.trim() })}
                disabled={variable.valueRedacted === true}
                placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
                spellCheck={false}
                aria-label={gt`Environment variable name ${{ number: index + 1 }}`}
                aria-invalid={
                  (variable.valueRedacted !== true && environmentRowBlocksPublish(variable)) ||
                  undefined
                }
              />
            );
            const removeButton = (
              <Button
                type="button"
                size="icon-micro"
                variant="ghost-destructive"
                onClick={() => removeVariable(variable.id)}
                aria-label={gt`Remove environment variable ${{ name: variable.name || index + 1 }}`}
              >
                <XIcon className="size-3" />
              </Button>
            );
            const sensitiveToggle =
              typeof variable.value === "string" ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-micro"
                      variant="ghost-muted"
                      disabled={variable.valueRedacted === true}
                      onClick={() => {
                        const sensitive = !variable.sensitive;
                        updateVariable(variable.id, {
                          sensitive,
                          ...(sensitive && variable.valueRedacted === undefined
                            ? {}
                            : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                        });
                      }}
                      aria-pressed={variable.sensitive}
                      aria-label={t("Mark environment variable {name} as sensitive", {
                        name: variable.name || index + 1,
                      })}
                    >
                      {variable.sensitive ? (
                        <LockIcon className="size-3" />
                      ) : (
                        <LockOpenIcon className="size-3" />
                      )}
                    </Button>
                  }
                  label={variable.sensitive ? t("Sensitive, stored separately") : t("Plain text")}
                  side="top"
                />
              ) : null;
            const layout = (source: ReactNode, value: ReactNode) => (
              <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border p-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {nameInput}
                  {source}
                  {removeButton}
                </div>
                <div className="flex min-w-0 items-start gap-1.5">
                  {value}
                  {sensitiveToggle}
                </div>
              </div>
            );
            return (
              <Fragment key={variable.id}>
                {variable.sensitive ? (
                  <SecretSourceInput
                    size="sm"
                    font="mono"
                    className="min-w-0 flex-1"
                    value={variable.valueRedacted ? "" : variable.value}
                    onCommit={(value) => updateVariable(variable.id, { value })}
                    placeholder={t("value")}
                    configured={variable.valueRedacted === true}
                    spellCheck={false}
                    aria-label={gt`Environment variable value ${{ number: index + 1 }}`}
                    sources={props.secretSources ?? []}
                    environmentId={props.environmentId}
                    onSecretChange={(secret) => setVariableSecret(variable.id, secret)}
                  >
                    {(parts) => layout(parts.source, parts.value)}
                  </SecretSourceInput>
                ) : (
                  layout(
                    null,
                    <DraftInput
                      size="sm"
                      font="mono"
                      className="min-w-0 flex-1"
                      value={
                        variable.valueRedacted || typeof variable.value !== "string"
                          ? ""
                          : variable.value
                      }
                      onCommit={(value) => updateVariable(variable.id, { value })}
                      autoComplete="off"
                      placeholder={t("value")}
                      spellCheck={false}
                      aria-label={gt`Environment variable value ${{ number: index + 1 }}`}
                    />,
                  )
                )}
              </Fragment>
            );
          })}
          <p className="text-xs text-muted-foreground">
            {rows.some((row) => row.valueRedacted === true)
              ? gt`Sensitive values are stored separately and never returned to the app. Enter a new value to rename a saved one or make it plain text.`
              : gt`Sensitive values are stored separately and never returned to the app.`}
          </p>
        </div>
      ) : null}
    </SettingsRow>
  );
}

function ProjectOverrideInheritance({
  projectEnabled,
  deviceEnabled,
}: {
  readonly projectEnabled: boolean;
  readonly deviceEnabled: boolean;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const layers = [
    {
      key: "project",
      label: gt({ context: "settings layer" })`Project`,
      enabled: projectEnabled,
      effective: true,
    },
    {
      key: "device",
      label: gt({ context: "settings layer" })`Device`,
      enabled: deviceEnabled,
      effective: false,
    },
  ];
  return (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="icon-micro"
                variant="ghost-muted"
                aria-label={t("Overridden for this project. Show where this value comes from")}
              />
            }
          />
        }
        label={t("Overridden for this project")}
        side="top"
      >
        <LayersIcon className="size-3 text-primary" />
      </SharedTooltipTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <ol role="list" className="px-3 py-2.5 text-sm">
          {layers.map((layer) => (
            <li
              key={layer.key}
              className={cn(
                "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-2 py-1",
                layer.effective && "bg-foreground/[0.06]",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  layer.effective ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {t(layer.label)}
              </span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  layer.effective ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {layer.enabled ? t("On") : t("Off")}
                {layer.effective ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
                ) : (
                  <span aria-hidden className="size-3.5 shrink-0" />
                )}
              </span>
            </li>
          ))}
        </ol>
      </PopoverPopup>
    </Popover>
  );
}

interface ProjectOverrideControl {
  readonly value: boolean | undefined;
  readonly effectiveEnabled: boolean;
  readonly onChange: (next: boolean) => void;
  readonly onReset: () => void;
}

export interface ProviderListButtonSortable {
  readonly ref: ReturnType<typeof useSortable>["setActivatorNodeRef"];
  readonly attributes: Pick<
    ReturnType<typeof useSortable>["attributes"],
    "aria-roledescription" | "aria-describedby"
  >;
  readonly listeners: ReturnType<typeof useSortable>["listeners"];
}

interface ProviderInstanceCardProps {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly driverOption: ProviderClientDefinition | undefined;
  readonly liveProvider: ServerProvider | undefined;
  readonly mode: "list" | "editor";
  readonly selected?: boolean | undefined;
  readonly onSelect?: (() => void) | undefined;
  readonly listButtonSortable?: ProviderListButtonSortable | undefined;
  readonly readOnly?: boolean | undefined;
  readonly canWriteSettings?: boolean;
  readonly onUpdate: (nextInstance: ProviderInstanceConfig) => Promise<boolean>;
  readonly onDelete?: (() => void) | undefined;
  readonly headerAction?: ReactNode | undefined;
  readonly account?: ReactNode;
  readonly runtimeInstall?: ReactNode;
  readonly showsConnectionControls?: boolean | undefined;
  readonly showsAccountInSetup?: boolean | undefined;
  readonly setup?: ReactNode;
  readonly runtime?: ReactNode;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  readonly onHiddenModelsChange: (
    next: ReadonlyArray<string>,
    affectedModels: ReadonlyArray<string>,
  ) => void;
  readonly onFavoriteModelsChange: (next: ReadonlyArray<string>) => void;
  readonly onToggleFavorite: (model: string) => void;
  readonly onModelOrderChange: (next: ReadonlyArray<string>) => void;
  readonly onSyncModels?: (() => void) | undefined;
  readonly isSyncingModels?: boolean | undefined;
  readonly onRunUpdate?: (() => void) | undefined;
  readonly onInstallRecommended?: (() => void) | undefined;
  readonly isUpdating?: boolean | undefined;
  readonly onAcceptUrlAuth?: ((action: AcpRegistryUrlAuthAction) => void) | undefined;
  readonly environmentId?: EnvironmentId | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly projectOverride?: ProjectOverrideControl | undefined;
  readonly acpProjects?:
    | ReadonlyArray<{
        readonly id: ProjectId;
        readonly title: string;
        readonly workspaceRoot: string;
      }>
    | undefined;
}

const EMPTY_ACP_PROJECTS: NonNullable<ProviderInstanceCardProps["acpProjects"]> = [];
const NO_SECRET_SOURCES: ReadonlyArray<SecretSource> = [];

/**
 * Every custom model save writes the whole list, so the next edit starts from the last list sent
 * until the config stream echoes it, which can land before or after the save's reply.
 */
function useCustomModelSaves(
  stored: ReadonlyArray<CustomModelDefinition>,
  save: (next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>,
) {
  const [saves, setSaves] = useState<ReadonlyArray<CustomModelSave>>([]);
  const storedKey = customModelsKey(stored);
  const [previousStoredKey, setPreviousStoredKey] = useState(storedKey);
  if (previousStoredKey !== storedKey) {
    setPreviousStoredKey(storedKey);
    // Unchanged contents can match a queued restore, so only a stream change can be an echo.
    setSaves((list) => pendingCustomModelSaves(list, storedKey));
  }
  const current = saves.at(-1)?.models ?? stored;
  const update = useStableCallback(async (next: ReadonlyArray<CustomModelDefinition>) => {
    const sent: CustomModelSave = { models: next, key: customModelsKey(next) };
    setSaves((list) => [...list, sent]);
    const saved = await save(next);
    setSaves((list) => settleCustomModelSave(list, sent, saved));
    return saved;
  });
  return [current, update] as const;
}

function ProviderInstanceModels({
  instance,
  liveModels,
  onUpdate,
  ...props
}: Omit<
  ComponentProps<typeof ProviderModelsSection>,
  "driverKind" | "models" | "customModels" | "onChange"
> & {
  readonly instance: ProviderInstanceConfig;
  readonly liveModels: ServerProvider["models"] | undefined;
  readonly onUpdate: ProviderInstanceCardProps["onUpdate"];
}) {
  const storedCustomModels =
    instance.config !== null && typeof instance.config === "object"
      ? (instance.config as Record<string, unknown>).customModels
      : undefined;
  const [customModels, updateCustomModels] = useCustomModelSaves(
    readCustomModelEntries(storedCustomModels),
    (next) => {
      const nextConfig = nextConfigBlobWithValue(
        instance.config,
        "customModels",
        next.map(toCustomModelSetting),
      );
      return onUpdate({ ...instance, config: nextConfig });
    },
  );
  return (
    <ProviderModelsSection
      {...props}
      driverKind={isProviderDriverKind(instance.driver) ? instance.driver : null}
      models={deriveProviderModelsForDisplay({
        liveModels,
        customModels,
        includeCustomModels: instance.driver !== "antigravity",
      })}
      customModels={customModels}
      onChange={updateCustomModels}
    />
  );
}

/** Unknown drivers stay read-only to preserve fork config. projectOverride switches affect only the
 * project, not instance.enabled. */
export function ProviderInstanceCard({
  instanceId,
  instance,
  driverOption,
  liveProvider,
  mode,
  selected = false,
  onSelect,
  listButtonSortable,
  readOnly = false,
  canWriteSettings = true,
  onUpdate,
  onDelete,
  headerAction,
  account,
  runtimeInstall,
  showsConnectionControls = false,
  showsAccountInSetup = false,
  setup,
  runtime,
  hiddenModels,
  favoriteModels,
  modelOrder,
  onHiddenModelsChange,
  onFavoriteModelsChange,
  onToggleFavorite,
  onModelOrderChange,
  onSyncModels,
  isSyncingModels,
  onRunUpdate,
  onInstallRecommended,
  isUpdating = false,
  onAcceptUrlAuth,
  environmentId,
  acpProjects = EMPTY_ACP_PROJECTS,
  secretSources = NO_SECRET_SOURCES,
  projectOverride,
}: ProviderInstanceCardProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const enabled = projectOverride?.effectiveEnabled ?? resolveProviderInstanceEnabled(instance);
  const effectiveProvider = liveProvider && { ...liveProvider, enabled };
  const compatibility = enabled ? liveProvider?.compatibilityAdvisory : undefined;
  const statusKey = enabled ? getProviderStatusKey(effectiveProvider) : "disabled";
  const statusStyle = PROVIDER_STATUS_STYLES[statusKey];
  const summary = enabled
    ? getProviderSummary(effectiveProvider, m)
    : { headline: gt({ context: "provider status" })`Disabled`, detail: null };
  const authEmail = liveProvider?.auth.email?.trim();
  const isAuthenticated = enabled && liveProvider?.auth.status === "authenticated";
  const authLabel =
    enabled && liveProvider?.auth.status === "authenticated"
      ? (providerAuthLabel(liveProvider.auth, m) ?? null)
      : null;
  const versionLabel = getProviderVersionLabel(liveProvider?.version);
  const updateAdvisory = getProviderVersionAdvisoryPresentation(
    liveProvider?.versionAdvisory,
    liveProvider?.compatibilityAdvisory,
    enabled,
    m,
  );
  const reinstallCommand =
    enabled && updateAdvisory === null ? getProviderReinstallCommand(liveProvider) : null;
  const isReinstall = reinstallCommand !== null;
  const versionAdvisory =
    updateAdvisory ??
    (isReinstall
      ? {
          title: gt`Reinstall needed`,
          detail: gt`This installation is missing files it needs to start. Reinstall it to fix it.`,
          updateCommand: reinstallCommand,
          emphasis: "strong" as const,
          targetVersion: null,
        }
      : null);
  const updateCommand = versionAdvisory?.updateCommand ?? null;
  const updateState = liveProvider?.updateState;
  const updateProgress = isUpdating
    ? ((updateState?.status === "queued" || updateState?.status === "running"
        ? updateState.message
        : null) ?? gt`Starting update`)
    : null;
  const updateProblem =
    !isUpdating && (updateState?.status === "failed" || updateState?.status === "unchanged")
      ? updateState.message
      : null;
  const restartNotice =
    enabled && !isUpdating && liveProvider ? getProviderRestartNotice(liveProvider) : null;
  const hasCompatibilityWarning =
    compatibility !== undefined &&
    compatibility.status !== "supported" &&
    compatibility.status !== "unknown";
  const VersionAdvisoryIcon =
    hasCompatibilityWarning || isReinstall ? AlertTriangleIcon : ArrowUpCircleIcon;
  const onRunVersionAction = readOnly
    ? undefined
    : versionAdvisory?.targetVersion
      ? onInstallRecommended
      : onRunUpdate;
  const urlAuthAction = liveProvider?.auth.action;
  const displayName =
    instance.displayName?.trim() || driverOption?.label || String(instance.driver);
  const accentColor = normalizeProviderAccentColor(instance.accentColor);
  const managedPolicy = useManagedPolicy(environmentId);
  const instanceLocks = managedInstanceLocks(managedPolicy, instance.driver, m);
  const managedDriverReason = isManagedDriverAllowed(managedPolicy, instance.driver)
    ? undefined
    : disallowedProviderMessage(
        managedPolicy?.organization,
        driverOption?.label ?? String(instance.driver),
      );
  const { copyToClipboard } = useCopyToClipboard<{ providerName: string }>({
    onCopy: ({ providerName }) => {
      toastManager.add({
        type: "success",
        title: t("{provider} update command copied", { provider: providerName }),
        description: t("Run it in a terminal when you are ready to update."),
      });
    },
    onError: (error, { providerName }) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: t("Could not copy {provider} update command", { provider: providerName }),
          description: error.message,
        }),
      );
    },
  });

  const [headerEdit, setHeaderEdit] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly name: string;
    readonly accentColor: string | undefined;
    readonly saving: boolean;
  } | null>(null);
  const isEditingHeader = mode === "editor" && !readOnly && headerEdit?.instanceId === instanceId;
  const headerDisplayName = isEditingHeader
    ? headerEdit.name.trim() || driverOption?.label || String(instance.driver)
    : displayName;
  const headerAccentColor = isEditingHeader ? headerEdit.accentColor : accentColor;

  const startHeaderEdit = () => {
    if (readOnly) return;
    setHeaderEdit({
      instanceId,
      name: instance.displayName ?? "",
      accentColor,
      saving: false,
    });
  };

  const cancelHeaderEdit = () => {
    setHeaderEdit((current) => (current?.instanceId === instanceId ? null : current));
  };

  const commitHeaderEdit = async () => {
    if (!headerEdit || headerEdit.instanceId !== instanceId || headerEdit.saving) return;
    const nextDisplayName = headerEdit.name.trim();
    const currentDisplayName = instance.displayName?.trim() ?? "";
    const nextAccentColor = normalizeProviderAccentColor(headerEdit.accentColor);
    if (nextDisplayName === currentDisplayName && nextAccentColor === accentColor) {
      setHeaderEdit(null);
      return;
    }
    setHeaderEdit((current) =>
      current && current.instanceId === instanceId ? { ...current, saving: true } : current,
    );
    const { displayName: _omitName, accentColor: _omitColor, ...rest } = instance;
    const saved = await onUpdate({
      ...rest,
      ...(nextDisplayName.length > 0 ? { displayName: nextDisplayName } : {}),
      ...(nextAccentColor ? { accentColor: nextAccentColor } : {}),
    } as ProviderInstanceConfig);
    setHeaderEdit((current) => {
      if (!current || current.instanceId !== instanceId) return current;
      return saved === false ? { ...current, saving: false } : null;
    });
  };

  const updateEnabled = (value: boolean) => {
    if (projectOverride) {
      projectOverride.onChange(value);
      return;
    }
    onUpdate({ ...instance, enabled: value });
  };

  const readsUsage = Object.values(PROVIDER_PRESENTATION).some(
    (presentation) => presentation.driverKind === instance.driver,
  );
  const updateUsageAccess = (allowed: boolean) =>
    onUpdate({ ...instance, usageAccess: allowed ? "allowed" : "denied" });

  const updateConfig = (nextConfig: Record<string, unknown> | undefined) => {
    const { config: _omit, ...rest } = instance;
    return onUpdate(
      nextConfig !== undefined
        ? ({ ...rest, config: nextConfig } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };

  const updateEnvironment = (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) => {
    const cleaned = environment.filter((variable) => variable.name.trim().length > 0);
    const { environment: _omit, ...rest } = instance;
    onUpdate(
      cleaned.length > 0
        ? ({ ...rest, environment: cleaned } as ProviderInstanceConfig)
        : (rest as ProviderInstanceConfig),
    );
  };
  const connectionMode =
    instance.driver === "codex"
      ? codexConnectionMode(instance.config)
      : instance.driver === "claudeAgent" && isClaudeByok(instance.config)
        ? "byok"
        : "existing";
  const connectionFingerprint = JSON.stringify([
    instance.driver,
    connectionMode,
    instance.environment,
  ]);
  const [connectionDraft, setConnectionDraft] = useState({
    fingerprint: connectionFingerprint,
    dirty: false,
  });
  const connectionDirty =
    connectionDraft.fingerprint === connectionFingerprint && connectionDraft.dirty;
  const [checkRevision, setCheckRevision] = useState(0);
  const isByok = connectionMode === "byok";
  const byokNames =
    instance.driver === "codex" ? CODEX_BYOK_ENVIRONMENT_NAMES : CLAUDE_BYOK_ENVIRONMENT_NAMES;
  const environmentFields = (driverOption?.environmentFields ?? []).filter(
    (field) => !isByok || !byokNames.has(field.name),
  );
  const environmentFieldNames = new Set([
    ...environmentFields.map((field) => field.name),
    ...(isByok || instance.driver === "codex" ? byokNames : []),
  ]);
  const genericEnvironment = providerEnvironmentWithoutNames(
    instance.environment,
    environmentFieldNames,
  );
  const updateGenericEnvironment = (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => {
    const dedicatedEnvironment = (instance.environment ?? []).filter((variable) =>
      environmentFieldNames.has(variable.name),
    );
    updateEnvironment([...dedicatedEnvironment, ...environment]);
  };
  const updateEnvironmentField = (field: ProviderEnvironmentField, value: string) => {
    updateEnvironment(nextProviderEnvironmentWithFieldValue(instance.environment, field, value));
  };
  const updateEnvironmentFieldSecret = (
    field: ProviderEnvironmentField,
    secret: SecretReference | undefined,
  ) => {
    updateEnvironment(nextProviderEnvironmentWithFieldSecret(instance.environment, field, secret));
  };
  const removeEnvironmentField = (field: ProviderEnvironmentField) => {
    updateEnvironment(providerEnvironmentWithoutNames(instance.environment, new Set([field.name])));
  };

  const titleIconNode = (
    <ProviderInstanceIcon
      driverKind={instance.driver}
      displayName={headerDisplayName}
      accentColor={headerAccentColor}
      acpRegistryAgentId={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "agentId") ?? undefined)
      }
      acpRegistryIconUrl={
        readConfigString(instance.config, "source") === "local"
          ? undefined
          : (readConfigString(instance.config, "registryIconUrl") ?? undefined)
      }
      showBadge={Boolean(headerAccentColor)}
      className="h-5 min-w-5"
      size="compact"
      iconClassName="size-4 text-foreground/80"
    />
  );

  const titleTailNode = headerAction ? (
    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{headerAction}</span>
  ) : null;

  const versionCodeNode = versionLabel ? (
    <code className="text-xs text-muted-foreground">{versionLabel}</code>
  ) : null;

  const statusDotNode =
    statusKey === "warning" || statusKey === "error" ? (
      <span className={cn("size-1.5 shrink-0 rounded-full", statusStyle.dot)} aria-hidden />
    ) : null;
  const needsAttention = statusKey === "warning" || statusKey === "error";
  const statusDiagnostic = hasCompatibilityWarning && needsAttention ? summary.detail : null;
  const inlineStatusDetail = hasCompatibilityWarning
    ? compatibility?.status === "broken"
      ? gt`Incompatible`
      : compatibility?.status === "unsupported"
        ? gt`Unsupported`
        : gt`Limited support`
    : summary.detail;
  const openRuntimeAdvanced = () => {
    const section = document.getElementById(`provider-instance-${instanceId}-runtime`);
    if (!section) return;
    const trigger = section.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]');
    if (trigger && trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    section.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  const editorStatusNode =
    isAuthenticated && authEmail && !showsAccountInSetup ? (
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {needsAttention ? statusDotNode : null}
          <span className="min-w-0 max-w-full">
            <T>
              Authenticated as{" "}
              <Var>
                <ProviderAuthEmail email={authEmail} />
              </Var>
            </T>
          </span>
          {authLabel ? <span>· {authLabel}</span> : null}
        </div>
        {inlineStatusDetail ? (
          <p className="min-w-0 leading-relaxed [overflow-wrap:anywhere]">
            {t(inlineStatusDetail)}
          </p>
        ) : null}
      </div>
    ) : (
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {statusDotNode}
          <span className="font-medium text-foreground/85">{summary.headline}</span>
        </div>
        {inlineStatusDetail ? (
          <p className="min-w-0 leading-relaxed [overflow-wrap:anywhere]">
            {t(inlineStatusDetail)}
          </p>
        ) : null}
        {liveProvider && !liveProvider.installed && !readOnly ? (
          <div className="pt-0.5">
            <Button type="button" size="xs" variant="outline" onClick={openRuntimeAdvanced}>
              {gt`Configure binary path`}
            </Button>
          </div>
        ) : null}
      </div>
    );
  const versionAdvisoryNode = versionAdvisory ? (
    <Popover>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size={mode === "list" ? "icon-micro" : "icon-xs"}
                variant="ghost-muted"
                className={mode === "list" ? "pointer-events-auto relative shrink-0" : undefined}
                aria-label={t("{status}, view details", {
                  status: updateProgress ? t("Updating") : versionAdvisory.title,
                })}
              >
                {updateProgress ? (
                  <Spinner tone="muted" {...(mode === "list" ? { size: "sm" as const } : {})} />
                ) : (
                  <VersionAdvisoryIcon
                    className={cn(
                      mode === "list" && "size-3.5",
                      (hasCompatibilityWarning || isReinstall) && "text-warning",
                    )}
                  />
                )}
              </Button>
            }
          />
        }
        label={updateProgress ? t("Updating") : versionAdvisory.title}
        side="top"
      />
      <PopoverPopup side="bottom" align="end" width="md" aria-label={versionAdvisory.title}>
        <div className="grid min-w-0 gap-3">
          <div className="grid gap-0.5">
            <p className="text-sm font-semibold leading-tight text-foreground">
              {versionAdvisory.title}
            </p>
            <p
              className={cn(
                "text-xs leading-snug [overflow-wrap:anywhere]",
                versionAdvisory.emphasis === "strong" ? "text-warning" : "text-muted-foreground",
              )}
            >
              {t(versionAdvisory.detail)}
            </p>
          </div>
          {updateCommand ? (
            <div className="flex min-w-0 items-center gap-1 rounded-md border border-border/70 bg-muted/40 py-0.5 pr-0.5 pl-2">
              <code className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground">
                {updateCommand}
              </code>
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    className="shrink-0"
                    onClick={() => copyToClipboard(updateCommand, { providerName: displayName })}
                    aria-label={t("Copy update command")}
                  >
                    <CopyIcon className="size-3" />
                  </Button>
                }
                label={t("Copy command")}
                side="top"
              />
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (mode === "list") {
    return (
      <div
        data-slot="settings-row"
        className={cn(
          "group relative flex min-h-18 items-center gap-3 px-3 py-3 transition-colors sm:px-4",
          selected
            ? "bg-foreground/[0.06] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
            : "hover:bg-muted/25",
        )}
      >
        <div
          className={cn(
            "pointer-events-none flex min-w-0 flex-1 items-start gap-3 rounded-md text-left transition-opacity",
            !enabled && !selected && "opacity-60 group-hover:opacity-100",
          )}
        >
          <button
            ref={listButtonSortable?.ref}
            type="button"
            className="pointer-events-auto absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            {...listButtonSortable?.attributes}
            {...listButtonSortable?.listeners}
            onClick={onSelect}
            aria-label={gt`Select ${{ provider: displayName }}`}
            aria-pressed={selected}
          />
          {listButtonSortable ? (
            <GripVerticalIcon
              aria-hidden
              className="mt-1 -ms-1 size-3.5 shrink-0 text-muted-foreground/45 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-70"
            />
          ) : null}
          {titleIconNode}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span dir="auto" className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
            </span>
            <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-muted-foreground/80">
              {statusDotNode && !updateProgress ? (
                <span className="flex h-[1.45em] shrink-0 items-center">{statusDotNode}</span>
              ) : null}
              <ProviderStatusDiagnostic detail={statusDiagnostic}>
                <span
                  tabIndex={statusDiagnostic ? 0 : undefined}
                  aria-live="polite"
                  className="pointer-events-auto line-clamp-2 [overflow-wrap:anywhere]"
                >
                  {updateProgress ? (
                    gt`Updating · ${{ progress: updateProgress }}`
                  ) : (
                    <>
                      {summary.headline}
                      {needsAttention && inlineStatusDetail ? ` · ${t(inlineStatusDetail)}` : null}
                    </>
                  )}
                </span>
              </ProviderStatusDiagnostic>
            </span>
          </span>
        </div>
        <span
          data-no-dnd="true"
          className="pointer-events-none relative flex h-5 shrink-0 items-center gap-1 *:pointer-events-auto"
        >
          {projectOverride?.value !== undefined ? (
            <span className="flex items-center">
              <ProjectOverrideInheritance
                projectEnabled={projectOverride.value}
                deviceEnabled={resolveProviderInstanceEnabled(instance)}
              />
              <SettingResetButton
                ariaLabel={gt`Reset ${{ provider: displayName }} enablement to default`}
                tooltip={gt`Reset to the device setting`}
                disabled={readOnly || !canWriteSettings}
                onClick={projectOverride.onReset}
              />
            </span>
          ) : null}
          {/* The policy refuses switching it on; switching it off stays the user's call. */}
          <ManagedControl reason={enabled ? undefined : managedDriverReason}>
            <Switch
              checked={enabled}
              disabled={
                isRetiredProviderDriver(instance.driver) ||
                readOnly ||
                (projectOverride !== undefined && !canWriteSettings)
              }
              onCheckedChange={(checked) => updateEnabled(Boolean(checked))}
              aria-label={gt`Enable ${{ provider: displayName }}`}
            />
          </ManagedControl>
        </span>
      </div>
    );
  }

  const editorHeaderAction = (
    <div className="flex shrink-0 items-center gap-1.5">
      {driverOption?.badgeLabel ? (
        <Badge variant="warning" size="sm" className="shrink-0">
          {driverOption.badgeLabel}
        </Badge>
      ) : null}
      {versionCodeNode}
      {versionAdvisoryNode}
      <span
        inert={readOnly}
        aria-disabled={readOnly || undefined}
        // Empty, it would still add a flex gap and pull the version off the column edge.
        className={cn("inline-flex items-center gap-1 empty:hidden", readOnly && "opacity-50")}
      >
        {titleTailNode}
        {onDelete ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-destructive"
            disabled={readOnly}
            onClick={onDelete}
            aria-label={gt`Delete instance ${{ instanceId }}`}
          >
            <Trash2Icon />
          </Button>
        ) : null}
      </span>
    </div>
  );

  // Provider status gets its own row instead of hanging under the name field.
  const statusContent = (
    <>
      <ProviderStatusDiagnostic detail={statusDiagnostic}>
        <div
          tabIndex={statusDiagnostic ? 0 : undefined}
          className="flex min-w-0 flex-wrap items-baseline gap-x-1.5"
        >
          {editorStatusNode}
        </div>
      </ProviderStatusDiagnostic>
      {versionAdvisory && onRunVersionAction ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="w-fit"
          disabled={isUpdating}
          onClick={onRunVersionAction}
        >
          {isUpdating ? <Spinner /> : <DownloadIcon />}
          {isUpdating
            ? gt`Updating`
            : versionAdvisory.targetVersion
              ? gt`Install ${{
                  version:
                    getProviderVersionLabel(versionAdvisory.targetVersion) ??
                    versionAdvisory.targetVersion,
                }}`
              : isReinstall
                ? gt`Reinstall`
                : gt`Update now`}
        </Button>
      ) : null}
      {updateProgress || updateProblem ? (
        <p
          aria-live="polite"
          className={cn(
            "text-xs leading-snug [overflow-wrap:anywhere]",
            updateProblem ? "text-warning" : "text-muted-foreground",
          )}
        >
          {t(updateProgress ?? updateProblem ?? "")}
        </p>
      ) : null}
      {restartNotice ? (
        <p aria-live="polite" className="text-xs leading-snug [overflow-wrap:anywhere]">
          {restartNotice}
        </p>
      ) : null}
      {urlAuthAction && onAcceptUrlAuth ? (
        <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
          <p>{urlAuthAction.message}</p>
          <code className="break-all text-2xs">{urlAuthAction.url}</code>
          <Button
            render={
              <a
                href={urlAuthAction.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => onAcceptUrlAuth(urlAuthAction)}
              />
            }
            size="xs"
            variant="outline"
            className="w-fit"
            disabled={readOnly}
          >
            <ExternalLinkIcon />
            {t("Continue authentication")}
          </Button>
        </div>
      ) : null}
    </>
  );

  const modelsSection = (
    <ProviderInstanceModels
      key={JSON.stringify([environmentId, instanceId, instance.driver, connectionMode])}
      instance={instance}
      liveModels={liveProvider?.models}
      onUpdate={onUpdate}
      canManageCustomModels={!readOnly}
      canWritePreferences={canWriteSettings}
      instanceId={instanceId}
      hiddenModels={hiddenModels}
      favoriteModels={favoriteModels}
      modelOrder={modelOrder}
      onHiddenModelsChange={onHiddenModelsChange}
      onFavoriteModelsChange={onFavoriteModelsChange}
      onToggleFavorite={onToggleFavorite}
      onModelOrderChange={onModelOrderChange}
      onSyncModels={onSyncModels}
      isSyncingModels={isSyncingModels}
    />
  );

  const runtimeFields = driverOption ? (
    <ProviderSettingsForm
      definition={driverOption}
      value={instance.config}
      idPrefix={`provider-instance-${instanceId}`}
      variant="settings"
      onChange={updateConfig}
      managed={instanceLocks && { keys: instanceLocks.configKeys, reason: instanceLocks.reason }}
      environmentId={environmentId}
    />
  ) : (
    <SettingsRow
      title={gt`Driver`}
      description={
        (instance.driver === "grok" ? liveProvider?.unavailableReason : undefined) ?? (
          <span>
            <T>
              This instance uses{" "}
              <code className="text-foreground">
                <Var>{String(instance.driver)}</Var>
              </code>
              , which is not available in this build. Its configuration is preserved.
            </T>
          </span>
        )
      }
    />
  );

  const isManagedConnectionDriver =
    instance.driver === "codex" || instance.driver === "claudeAgent";
  const hasConnectionSelector =
    isManagedConnectionDriver && Boolean(environmentId) && showsConnectionControls;
  const connectionControlDisabled =
    readOnly ||
    connectionDirty ||
    !!instanceLocks?.configKeys.size ||
    !!instanceLocks?.wholeEnvironment ||
    !!instanceLocks?.environmentNames.size;
  const connectionBody =
    isByok && environmentId ? (
      <ProviderByokSettings
        onDirtyChange={(dirty) => setConnectionDraft({ fingerprint: connectionFingerprint, dirty })}
        onSaved={() => setCheckRevision((value) => value + 1)}
        key={connectionFingerprint}
        instance={instance}
        instanceId={instanceId}
        environmentId={environmentId}
        readOnly={
          readOnly ||
          !!instanceLocks?.wholeEnvironment ||
          [...byokNames].some((name) => instanceLocks?.environmentNames.has(name))
        }
        secretSources={secretSources}
      />
    ) : (
      account
    );
  const showCodexRuntimeSource =
    instance.driver === "codex" && Boolean(environmentId) && showsConnectionControls;
  const isCodexManaged =
    instance.driver === "codex" && readCodexSetupMode(instance.config) === "managed";
  const hasRuntimeFields =
    !driverOption || deriveProviderSettingsFields(driverOption, undefined, m).length > 0;
  const foldsRuntimeIntoAdvanced =
    isCodexManaged || instance.driver === "claudeAgent" || instance.driver === "codex";
  const usageAccessRow = readsUsage ? (
    <SettingsRow
      title={gt`Usage access`}
      description={<UsageAccessReads driver={instance.driver} />}
      control={
        <Switch
          checked={instance.usageAccess === "allowed"}
          disabled={readOnly}
          onCheckedChange={(checked) => updateUsageAccess(Boolean(checked))}
          aria-label={gt`Usage access for ${{ provider: displayName }}`}
        />
      }
    />
  ) : null;
  const environmentVariablesBlock = (
    <div
      inert={instanceLocks?.wholeEnvironment || undefined}
      aria-disabled={instanceLocks?.wholeEnvironment || undefined}
    >
      {instanceLocks?.wholeEnvironment ? (
        <div className="px-4 py-2 sm:px-6">
          <ManagedNotice>{instanceLocks.reason}</ManagedNotice>
        </div>
      ) : null}
      <div className={instanceLocks?.wholeEnvironment ? "opacity-50" : undefined}>
        <ProviderEnvironmentSection
          environment={genericEnvironment}
          onChange={updateGenericEnvironment}
          secretSources={secretSources}
          environmentId={environmentId}
          managed={
            instanceLocks && {
              names: instanceLocks.environmentNames,
              reason: instanceLocks.reason,
            }
          }
        />
      </div>
    </div>
  );

  return (
    <>
      <header
        data-provider-detail-header
        className="flex flex-col gap-2 px-4 pt-5 pb-4 sm:px-6 sm:pt-6 sm:pb-5"
      >
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          {isEditingHeader ? (
            <div
              role="group"
              aria-label={t("Display name")}
              className="flex min-w-0 flex-1 items-center gap-1.5"
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape" && !event.defaultPrevented) {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelHeaderEdit();
                }
              }}
            >
              {titleIconNode}
              <span
                inert={headerEdit.saving || undefined}
                className={cn("inline-flex shrink-0", headerEdit.saving && "opacity-64")}
              >
                <ProviderAccentColorPicker
                  layout="inline"
                  displayName={headerDisplayName}
                  value={headerEdit.accentColor}
                  onCommit={(nextColor) =>
                    setHeaderEdit((current) =>
                      current && current.instanceId === instanceId
                        ? { ...current, accentColor: normalizeProviderAccentColor(nextColor) }
                        : current,
                    )
                  }
                />
              </span>
              <Input
                id={`provider-instance-${instanceId}-display-name`}
                dir="auto"
                size="sm"
                className="min-w-28 max-w-60 flex-1"
                value={headerEdit.name}
                disabled={headerEdit.saving}
                onChange={(event) => {
                  const nextName = event.currentTarget.value;
                  setHeaderEdit((current) =>
                    current && current.instanceId === instanceId
                      ? { ...current, name: nextName }
                      : current,
                  );
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitHeaderEdit();
                  }
                }}
                placeholder={driverOption?.label ?? gt`Instance label`}
                aria-label={t("Display name")}
                spellCheck={false}
                autoFocus
              />
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    disabled={headerEdit.saving}
                    onClick={() => void commitHeaderEdit()}
                    aria-label={t("Save")}
                  >
                    <CheckIcon aria-hidden className="size-3.5" />
                  </Button>
                }
                label={t("Save")}
                side="top"
              />
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost-muted"
                    disabled={headerEdit.saving}
                    onClick={cancelHeaderEdit}
                    aria-label={t("Cancel")}
                  >
                    <XIcon aria-hidden className="size-3.5" />
                  </Button>
                }
                label={t("Cancel")}
                side="top"
              />
            </div>
          ) : (
            <div className="group/provider-title flex min-w-0 items-center gap-2">
              {titleIconNode}
              <h2 className="truncate text-lg font-semibold tracking-tight text-foreground">
                {displayName}
              </h2>
              <div className="ms-1 shrink-0 empty:hidden">
                <ProviderUsageBadge
                  environmentId={environmentId ?? null}
                  instanceId={instanceId}
                  displayName={displayName}
                  limits={liveProvider?.usageLimits}
                  hideWhenUnavailable={
                    !readsUsage ||
                    liveProvider?.installed === false ||
                    liveProvider?.status === "error"
                  }
                />
              </div>
              {!readOnly ? (
                <span className="flex shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/provider-title:opacity-100 group-focus-within/provider-title:opacity-100 focus-within:opacity-100 motion-reduce:transition-none">
                  <SharedTooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        onClick={startHeaderEdit}
                        aria-label={gt`Edit name and color for ${{ provider: displayName }}`}
                      >
                        <PencilIcon aria-hidden className="size-3.5" />
                      </Button>
                    }
                    label={gt`Edit name and color`}
                    side="top"
                  />
                </span>
              ) : null}
            </div>
          )}
          {editorHeaderAction}
        </div>
        <div className="flex flex-col gap-2 text-xs text-muted-foreground">{statusContent}</div>
      </header>

      {hasConnectionSelector || connectionBody || readsUsage ? (
        <SettingsSection title={t("Connection")}>
          {hasConnectionSelector && environmentId ? (
            <ProviderConnectionModeRow
              codex={instance.driver === "codex"}
              environmentId={environmentId}
              instanceId={instanceId}
              config={instance.config}
              disabled={connectionControlDisabled}
              onChange={updateConfig}
            />
          ) : null}
          {connectionBody}
          {usageAccessRow}
        </SettingsSection>
      ) : null}

      {showCodexRuntimeSource || runtimeInstall ? (
        <SettingsSection title={t("Runtime")}>
          {showCodexRuntimeSource ? (
            <CodexRuntimeSourceRow
              config={instance.config}
              disabled={connectionControlDisabled}
              onChange={updateConfig}
            />
          ) : null}
          {runtimeInstall}
        </SettingsSection>
      ) : null}

      {setup || environmentFields.length > 0 ? (
        <SettingsSection title={gt`Setup`}>
          {setup}
          {environmentFields.length > 0 ? (
            <div
              inert={readOnly}
              aria-disabled={readOnly || undefined}
              className={readOnly ? "opacity-50 select-none" : undefined}
            >
              {environmentFields.map((field) => (
                <ProviderEnvironmentFieldRow
                  key={field.name}
                  field={field}
                  variable={readProviderEnvironmentVariable(instance.environment, field.name)}
                  idPrefix={`provider-instance-${instanceId}`}
                  onCommit={updateEnvironmentField}
                  onSecretChange={updateEnvironmentFieldSecret}
                  onRemove={removeEnvironmentField}
                  managedReason={
                    instanceLocks?.wholeEnvironment ||
                    instanceLocks?.environmentNames.has(field.name)
                      ? instanceLocks.reason
                      : undefined
                  }
                  secretSources={secretSources}
                  environmentId={environmentId}
                />
              ))}
            </div>
          ) : null}
        </SettingsSection>
      ) : null}

      {!foldsRuntimeIntoAdvanced && hasRuntimeFields ? (
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          <SettingsSection title={t("Runtime")}>{runtimeFields}</SettingsSection>
        </div>
      ) : null}

      <FoldedSettingsSection
        key={instanceId}
        id={`provider-instance-${instanceId}-runtime`}
        title={
          isCodexManaged && !(showCodexRuntimeSource || runtimeInstall)
            ? t("Runtime")
            : t("Advanced settings")
        }
        headerPlacement="outside"
      >
        <div
          inert={readOnly}
          aria-disabled={readOnly || undefined}
          className={readOnly ? "opacity-50 select-none" : undefined}
        >
          {isCodexManaged
            ? (runtime ?? runtimeFields)
            : foldsRuntimeIntoAdvanced && hasRuntimeFields
              ? runtimeFields
              : null}
          {environmentVariablesBlock}
        </div>
      </FoldedSettingsSection>
      {environmentId !== undefined && liveProvider?.driver === "acpRegistry" ? (
        <AcpSessionManagementSection
          environmentId={environmentId}
          instanceId={instanceId}
          provider={liveProvider}
          projects={acpProjects}
          readOnly={readOnly}
        />
      ) : null}

      {driverOption !== undefined ? (
        <SettingsSection title={t("Models")}>
          <div className="px-4 py-3 sm:px-6">
            <p className="mb-3 text-xs text-muted-foreground">
              {t(
                "Model preferences and custom models are saved on the selected environment and shared across connected devices.",
              )}
            </p>
            {isByok && environmentId ? (
              <ProviderModelChecks
                key={`${environmentId}:${instanceId}`}
                fingerprint={JSON.stringify([instance.config, instance.environment, checkRevision])}
                environmentId={environmentId}
                instanceId={instanceId}
                disabled={readOnly || connectionDirty || !enabled}
              >
                {modelsSection}
              </ProviderModelChecks>
            ) : (
              modelsSection
            )}
          </div>
        </SettingsSection>
      ) : null}
    </>
  );
}
import { isClaudeByok } from "@t3tools/shared/claudeByok";
import { ProviderByokSettings, CLAUDE_BYOK_ENVIRONMENT_NAMES } from "./ClaudeByokSettings";
