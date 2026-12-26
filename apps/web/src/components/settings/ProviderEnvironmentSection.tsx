import {
  ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER,
  type EnvironmentDraftRow,
  environmentRowBlocksPublish,
  environmentVariableIssueText,
  makeEnvironmentDraftRow,
  patchEnvironmentRow,
  providerEnvironmentsEqual,
  publishEnvironmentRows,
  reconcileEnvironmentDraft,
  seedEnvironmentDraft,
  withEnvironmentRowSecret,
} from "@t3tools/client-runtime/provider-environment-variables";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceEnvironmentVariable } from "@t3tools/contracts/providerInstance";
import type { ProviderSignInKey } from "@t3tools/provider-core/client";
import { LockIcon, LockOpenIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type SecretSource, SecretSourceInput } from "./SecretSourceInput";
import { ClearFieldButton, WIDE_SETTINGS_CONTROL_CLASSNAME } from "./ProviderSettingsForm";
import { SaveMark, type SaveResult, useSaveFeedback } from "./SaveFeedback";
import { SettingsRow } from "./settingsLayout";

export function readProviderEnvironmentVariable(
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
  name: string,
): ProviderInstanceEnvironmentVariable | undefined {
  return environment?.find((variable) => variable.name === name);
}

/** The key a provider can use in place of a sign-in. It takes the account's row while in use. */
export function ProviderSignInKeyRow({
  signInKey,
  variable,
  managedReason,
  readOnly,
  secretSources,
  environmentId,
  onChange,
  onSecretChange,
  onClose,
}: {
  /** From `signInKeyText`. */
  readonly signInKey: ProviderSignInKey;
  readonly variable: ProviderInstanceEnvironmentVariable | undefined;
  readonly managedReason: string | undefined;
  readonly readOnly: boolean;
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly environmentId: EnvironmentId | undefined;
  readonly onChange: (value: string) => SaveResult;
  readonly onSecretChange: (secret: SecretReference | undefined) => SaveResult;
  /** Goes back to signing in, removing the key if one is set. */
  readonly onClose: () => SaveResult;
}) {
  const inputId = useId();
  const save = useSaveFeedback();
  return (
    <SettingsRow
      title={
        <>
          <label htmlFor={inputId}>{signInKey.label}</label>
          <SaveMark status={save.status} />
        </>
      }
      description={signInKey.description}
      managed={managedReason}
      control={
        <div
          inert={readOnly}
          className={cn(
            "flex items-start gap-2",
            WIDE_SETTINGS_CONTROL_CLASSNAME,
            readOnly && "opacity-50 select-none",
          )}
        >
          <SecretSourceInput
            id={inputId}
            size="sm"
            className="min-w-0 flex-1"
            value={variable === undefined || variable.valueRedacted ? "" : variable.value}
            onCommit={(next) => save.track(onChange(next))}
            placeholder={signInKey.placeholder}
            configured={variable?.valueRedacted === true}
            spellCheck={false}
            autoFocus={variable === undefined}
            aria-label={signInKey.label}
            sources={secretSources}
            environmentId={environmentId}
            onSecretChange={(secret) => save.track(onSecretChange(secret))}
          />
          {variable === undefined ? (
            <Button size="sm" variant="ghost" onClick={onClose}>
              <T>Cancel</T>
            </Button>
          ) : (
            <ClearFieldButton field={signInKey.label} onClick={() => save.track(onClose())} />
          )}
        </div>
      }
    />
  );
}

function EnvironmentVariableRow({
  variable,
  number,
  focusName,
  duplicate,
  managed,
  secretSources,
  environmentId,
  onChange,
  onSecretChange,
  onRemove,
}: {
  readonly variable: EnvironmentDraftRow;
  readonly number: number;
  readonly focusName: boolean;
  readonly duplicate: boolean;
  readonly managed: ProviderEnvironmentSectionProps["managed"];
  readonly secretSources: ReadonlyArray<SecretSource>;
  readonly environmentId: EnvironmentId | undefined;
  readonly onChange: (patch: Partial<Omit<EnvironmentDraftRow, "id">>) => void;
  readonly onSecretChange: (secret: SecretReference | undefined) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const messageId = useId();
  const [refusedName, setRefusedName] = useState(false);
  const stored = variable.valueRedacted === true;
  const label = variable.name || number;
  const unnamed = variable.name.trim() === "";
  const blocks = environmentRowBlocksPublish(variable);
  const problem = refusedName
    ? environmentVariableIssueText("managed", managed?.reason, resolve)
    : !blocks
      ? null
      : unnamed
        ? gt`Not saved yet. Enter a name.`
        : environmentVariableIssueText("name", undefined, resolve);
  const hint =
    problem ??
    (unnamed
      ? gt`Not saved yet. Enter a name.`
      : duplicate
        ? gt`Another variable has this name. Only the last one is used.`
        : null);

  const commitName = (text: string) => {
    const name = text.trim();
    // A row named like a pinned variable renders as the policy's, with no way to edit or remove it.
    const refused = managed?.names.has(name) === true;
    setRefusedName(refused);
    if (!refused) onChange({ name });
  };
  const valueProps = {
    size: "sm",
    font: "mono",
    className: "min-w-0 flex-1",
    value: stored || typeof variable.value !== "string" ? "" : variable.value,
    onCommit: (value: string) => onChange({ value }),
    placeholder: gt({ context: "placeholder for an environment variable value" })`value`,
    spellCheck: false,
    "aria-label": gt`Environment variable value ${{ number }}`,
  } as const;

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex min-w-0 flex-wrap items-start gap-1.5 @min-[32rem]/settings-row:flex-nowrap">
        <DraftInput
          size="sm"
          font="mono"
          className="w-full min-w-0 @min-[32rem]/settings-row:w-2/5 @min-[32rem]/settings-row:shrink-0"
          value={variable.name}
          onCommit={commitName}
          autoFocus={focusName}
          autoComplete="off"
          disabled={stored}
          placeholder={ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER}
          spellCheck={false}
          aria-label={gt`Environment variable name ${{ number }}`}
          aria-invalid={(!stored && problem !== null) || undefined}
          aria-describedby={hint === null ? undefined : messageId}
        />
        {variable.sensitive ? (
          <SecretSourceInput
            {...valueProps}
            value={stored ? "" : variable.value}
            configured={stored}
            sources={secretSources}
            environmentId={environmentId}
            onSecretChange={onSecretChange}
          >
            {({ source, value }) => (
              <>
                {source}
                {value}
              </>
            )}
          </SecretSourceInput>
        ) : (
          <DraftInput {...valueProps} autoComplete="off" />
        )}
        {typeof variable.value === "string" ? (
          <SharedTooltipTrigger
            render={
              <span className="inline-flex">
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-muted"
                  disabled={stored}
                  onClick={() => {
                    const sensitive = !variable.sensitive;
                    onChange({
                      sensitive,
                      ...(sensitive && variable.valueRedacted === undefined
                        ? {}
                        : { valueRedacted: sensitive ? variable.valueRedacted : false }),
                    });
                  }}
                  aria-pressed={variable.sensitive}
                  aria-label={gt`Mark environment variable ${{ name: label }} as sensitive`}
                >
                  {variable.sensitive ? (
                    <LockIcon className="size-3.5" />
                  ) : (
                    <LockOpenIcon className="size-3.5" />
                  )}
                </Button>
              </span>
            }
            label={
              stored
                ? gt`Saved as a secret. Enter a new value to make it plain text.`
                : variable.sensitive
                  ? gt`Secret. Click to make it plain text that stays visible.`
                  : gt`Plain text. Click to make it a secret that is hidden once saved.`
            }
          />
        ) : (
          <span className="hidden size-7 shrink-0 @min-[32rem]/settings-row:block" />
        )}
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={onRemove}
              aria-label={gt`Remove environment variable ${{ name: label }}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          }
          label={gt`Remove variable`}
        />
      </div>
      {hint === null ? null : (
        <p
          id={messageId}
          role={problem === null ? undefined : "alert"}
          className={
            problem === null ? "text-2xs text-muted-foreground" : "text-2xs text-destructive"
          }
        >
          {hint}
        </p>
      )}
    </div>
  );
}

interface ProviderEnvironmentSectionProps {
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
  /** Returning whether the change was saved shows it beside the title. */
  readonly onChange: (
    environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
  ) => SaveResult;
  /** Variables an administrator's policy pins: listed by name, never editable or removable. */
  readonly managed?: { readonly names: ReadonlySet<string>; readonly reason: string } | undefined;
  readonly secretSources?: ReadonlyArray<SecretSource>;
  readonly environmentId?: EnvironmentId | undefined;
}

export function ProviderEnvironmentSection(props: ProviderEnvironmentSectionProps) {
  const gt = useGT();
  const save = useSaveFeedback();
  const [addedId, setAddedId] = useState<string | null>(null);
  const [storedDraft, setDraft] = useState(() => seedEnvironmentDraft(props.environment));
  const draft = reconcileEnvironmentDraft(storedDraft, props.environment);
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;

  /** The variables save as one list, so one row that can't be saved holds back the others. */
  const updateRows = (nextRows: ReadonlyArray<EnvironmentDraftRow>) => {
    const published = publishEnvironmentRows(nextRows);
    if (published === null) {
      setDraft({ ...draft, rows: nextRows });
      return;
    }
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: published });
    save.track(props.onChange(published));
  };
  const updateRow = (id: string, update: (row: EnvironmentDraftRow) => EnvironmentDraftRow) =>
    updateRows(rows.map((row) => (row.id === id ? update(row) : row)));

  const addVariable = () => {
    const added = makeEnvironmentDraftRow();
    setAddedId(added.id);
    setDraft({ ...draft, rows: [...rows, added] });
  };

  const publishable = publishEnvironmentRows(rows);
  const failed =
    save.status === "failed" &&
    publishable !== null &&
    !providerEnvironmentsEqual(publishable, props.environment);

  return (
    <SettingsRow
      title={
        <>
          <T>Environment variables</T>
          <SaveMark
            status={save.status === "failed" && !failed ? "idle" : save.status}
            onRetry={() => updateRows(rows)}
          />
        </>
      }
      description={gt`Set each time this provider starts, for example an API key or a base URL.`}
      control={
        <Button type="button" size="sm" variant="outline" onClick={addVariable}>
          <PlusIcon />
          <T>Add variable</T>
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-3 pb-2 @min-[32rem]/settings-row:space-y-2">
          {rows.map((variable, index) =>
            props.managed?.names.has(variable.name) ? (
              <div key={variable.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <code className="min-w-0 truncate text-xs @min-[32rem]/settings-row:w-2/5 @min-[32rem]/settings-row:shrink-0">
                  {variable.name}
                </code>
                <span className="text-xs text-muted-foreground">{props.managed.reason}</span>
              </div>
            ) : (
              <EnvironmentVariableRow
                key={variable.id}
                variable={variable}
                number={index + 1}
                focusName={variable.id === addedId}
                duplicate={rows.some((row, at) => at !== index && row.name === variable.name)}
                managed={props.managed}
                secretSources={props.secretSources ?? []}
                environmentId={props.environmentId}
                onChange={(patch) =>
                  updateRow(variable.id, (row) => patchEnvironmentRow(row, patch))
                }
                onSecretChange={(secret) =>
                  updateRow(variable.id, (row) => withEnvironmentRowSecret(row, secret))
                }
                onRemove={() => updateRows(rows.filter((row) => row.id !== variable.id))}
              />
            ),
          )}
          {publishable === null && rows.length > 1 ? (
            <p className="text-xs text-muted-foreground">
              <T>Changes to the other variables are saved once the marked one is fixed.</T>
            </p>
          ) : null}
          {rows.some((row) => row.valueRedacted === true) ? (
            <p className="text-xs text-muted-foreground">
              <T>To rename a saved secret or make it plain text, enter its value again.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
