import { useState } from "react";
import { type ArgumentRow, commandArgumentsEqual } from "@t3tools/client-runtime/argument-rows";
import { newProviderField } from "@t3tools/client-runtime/new-provider";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  configuredCommandArgs,
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  type ProviderSettingsFieldModel,
  readProviderConfigBoolean,
  readProviderConfigString,
  readSelectValue,
  reconcileRowsDraft,
  seedRowsDraft,
  type SettingsFormDefinition,
  toCommandArgumentRows,
} from "@t3tools/client-runtime/provider-settings-form";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, XIcon } from "lucide-react";

import { Button, InlineButton } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ArgumentRows } from "./ArgumentRows";
import { SaveMark, type SaveResult, useSaveFeedback } from "./SaveFeedback";
import { SecretInput } from "./SecretInput";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

/** For a single control in a settings row: a path, address or key needs the room. */
export const WIDE_SETTINGS_CONTROL_CLASSNAME =
  "w-full min-w-0 @min-[32rem]/settings-row:w-[min(24rem,50cqw)]";

/** Empties one field. */
export function ClearFieldButton({
  field,
  onClick,
}: {
  readonly field: string;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const label = gt`Clear ${{ field }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-muted"
          onClick={onClick}
          aria-label={label}
        >
          <XIcon className="size-3.5" />
        </Button>
      }
      label={label}
    />
  );
}

function ProviderCommandArguments({
  value,
  onChange,
  managedReason,
}: Pick<ProviderSettingsFormProps, "value" | "onChange"> & {
  readonly managedReason: string | undefined;
}) {
  const args = configuredCommandArgs(value);
  const [storedDraft, setDraft] = useState(() => seedRowsDraft(args, toCommandArgumentRows));
  const draft = reconcileRowsDraft(storedDraft, args, commandArgumentsEqual, (incoming) =>
    toCommandArgumentRows(incoming, storedDraft.rows),
  );
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;
  const save = useSaveFeedback();
  const unsaved = !commandArgumentsEqual(
    rows.map((row) => row.value),
    args,
  );

  const updateArguments = (nextRows: ReadonlyArray<ArgumentRow>) => {
    const next = nextRows.map((row) => row.value);
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: next });
    const config =
      value !== null && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
    save.track(onChange({ ...config, commandArgs: next }));
  };

  return (
    <ArgumentRows
      rows={rows}
      onChange={updateArguments}
      commitOnBlur
      readOnly={managedReason !== undefined}
    >
      {({ title, description, addButton, list }) => (
        <SettingsRow
          title={
            <>
              {title}
              <SaveMark
                status={save.status === "failed" && !unsaved ? "idle" : save.status}
                onRetry={() => updateArguments(rows)}
              />
            </>
          }
          description={description}
          managed={managedReason}
          control={addButton}
        >
          {list === null ? null : <div className="mt-3 pb-2">{list}</div>}
        </SettingsRow>
      )}
    </ArgumentRows>
  );
}

interface ProviderSettingsFormProps {
  readonly definition: SettingsFormDefinition;
  readonly value: unknown;
  readonly idPrefix: string;
  /** Returning whether the change was saved shows it beside the field. */
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => SaveResult;
  /** Whether the instance is still being added, so its empty fields say what the server fills in. */
  readonly adding?: boolean | undefined;
  /** Config keys an administrator's policy pins, shown inert with the reason. */
  readonly managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
  /** Where the secret providers offered for `SettingsSecretValue` fields are configured. */
  readonly environmentId?: EnvironmentId | undefined;
  /** Only the fields that decide how it signs in, or only the others. All without it. */
  readonly part?: "signIn" | "launch" | undefined;
}

function SecretSettingsControl({
  field,
  value,
  inputId,
  descriptionId,
  environmentId,
  onChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly onChange: ProviderSettingsFormProps["onChange"];
}) {
  const sources = useSecretSources(environmentId);
  const saved =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[field.key]
      : undefined;
  const reference = isSecretReference(saved) ? saved : undefined;
  const configured = reference !== undefined || (typeof saved === "string" && saved.length > 0);
  return (
    <div className={`flex items-start gap-2 ${WIDE_SETTINGS_CONTROL_CLASSNAME}`}>
      <SecretSourceInput
        id={inputId}
        aria-describedby={descriptionId}
        aria-label={field.label}
        size="sm"
        className="min-w-0 flex-1"
        value={reference ?? ""}
        configured={reference === undefined && configured}
        sources={sources}
        environmentId={environmentId}
        onCommit={(next) => onChange(nextProviderConfigWithFieldValue(value, field, next))}
        onSecretChange={(secret) =>
          onChange(nextProviderConfigWithFieldValue(value, field, secret ?? ""))
        }
      />
      {configured ? (
        <ClearFieldButton
          field={field.label}
          onClick={() => onChange(nextProviderConfigWithFieldValue(value, field, ""))}
        />
      ) : null}
    </div>
  );
}

function ProviderSettingsSelect({
  field,
  value,
  inputId,
  size,
  className,
  onChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly size: "sm" | "xs";
  readonly className?: string | undefined;
  readonly onChange: ProviderSettingsFormProps["onChange"];
}) {
  const options = field.options ?? [];
  const fallback = options[0]?.value ?? "";
  const current = readSelectValue(value, field.key, options);
  const label = options.find((option) => option.value === current)?.label ?? current;
  return (
    <Select
      value={current}
      onValueChange={(next) => {
        if (typeof next !== "string") return;
        onChange(nextProviderConfigWithFieldValue(value, field, next === fallback ? "" : next));
      }}
    >
      <SelectTrigger id={inputId} size={size} className={className} aria-label={field.label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ProviderSettingsTextInput({
  field,
  value,
  invalid,
  inputId,
  descriptionId,
  onCommit,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: string;
  readonly invalid: boolean;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly onCommit: (next: string) => void;
}) {
  return (
    <div
      className={`flex flex-col gap-1 ${
        field.short
          ? "w-full min-w-0 @min-[32rem]/settings-row:w-56"
          : WIDE_SETTINGS_CONTROL_CLASSNAME
      }`}
    >
      <DraftInput
        dir="ltr"
        id={inputId}
        aria-describedby={descriptionId}
        size="sm"
        className="w-full max-w-full"
        type={field.control === "password" ? "password" : undefined}
        autoComplete={field.control === "password" ? "off" : undefined}
        value={value}
        placeholder={field.placeholder}
        onCommit={onCommit}
        aria-invalid={invalid || undefined}
        spellCheck={false}
      />
      {invalid ? (
        <p role="alert" className="text-2xs text-destructive">
          <T>Enter a valid value. It was not saved.</T>
        </p>
      ) : null}
    </div>
  );
}

interface ProviderSettingsFieldRowProps {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly onChange: ProviderSettingsFormProps["onChange"];
  readonly managedReason?: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}

function ProviderSettingsFieldRow({
  field,
  value,
  idPrefix,
  onChange,
  managedReason,
  environmentId,
}: ProviderSettingsFieldRowProps) {
  const inputId = `${idPrefix}-${field.key}`;
  const save = useSaveFeedback();
  const change = (next: Record<string, unknown> | undefined) => save.track(onChange(next));
  const persisted = readProviderConfigString(value, field.key);
  // Typed text the saved config does not have yet. It stays in the field until the config moves on.
  const [storedAttempt, setAttempt] = useState<{
    readonly persisted: string;
    readonly text: string;
    readonly invalid: boolean;
  } | null>(null);
  const attempt = storedAttempt?.persisted === persisted ? storedAttempt : null;
  if (storedAttempt !== null && attempt === null) setAttempt(null);
  const shownText =
    attempt !== null && (attempt.invalid || save.status !== "idle") ? attempt.text : persisted;
  const commitText = (text: string) => {
    const clears = field.clearWhenEmpty === "omit" && text.trim().length === 0;
    const invalid = !clears && field.accepts?.(text) === false;
    setAttempt({ persisted, text, invalid });
    if (invalid) save.track();
    else change(nextProviderConfigWithFieldValue(value, field, text));
  };
  const failedText = save.status === "failed" ? attempt?.text : undefined;
  const isText = field.control === "text" && !field.secret;

  const descriptionContent =
    field.description || field.descriptionLink ? (
      <>
        {field.description}
        {field.descriptionLink ? (
          <>
            {" "}
            <InlineButton
              render={
                <a href={field.descriptionLink.href} target="_blank" rel="noreferrer noopener" />
              }
            >
              {field.descriptionLink.label}
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          </>
        ) : null}
      </>
    ) : null;

  const descriptionId = descriptionContent ? `${inputId}-description` : undefined;
  const secretConfigured = field.secret === true && persisted.length > 0;
  const control =
    field.control === "switch" ? (
      <Switch
        checked={readProviderConfigBoolean(value, field.key, field.defaultBooleanValue)}
        onCheckedChange={(checked) =>
          change(nextProviderConfigWithFieldValue(value, field, Boolean(checked)))
        }
        aria-label={field.label}
        aria-describedby={descriptionId}
      />
    ) : field.control === "select" ? (
      <ProviderSettingsSelect
        field={field}
        value={value}
        inputId={inputId}
        size="sm"
        className="w-full max-w-full @min-[32rem]/settings-row:w-56"
        onChange={change}
      />
    ) : field.control === "textarea" ? (
      <Textarea
        dir="ltr"
        id={inputId}
        aria-describedby={descriptionId}
        className="w-full max-w-full @min-[32rem]/settings-row:w-[min(24rem,50cqw)]"
        value={readProviderConfigString(value, field.key)}
        onChange={(event) =>
          change(nextProviderConfigWithFieldValue(value, field, event.target.value))
        }
        placeholder={field.placeholder}
        spellCheck={false}
      />
    ) : field.acceptsSecretReference && environmentId !== undefined ? (
      <SecretSettingsControl
        field={field}
        value={value}
        inputId={inputId}
        descriptionId={descriptionId}
        environmentId={environmentId}
        onChange={change}
      />
    ) : field.secret ? (
      <div className={`flex items-center gap-2 ${WIDE_SETTINGS_CONTROL_CLASSNAME}`}>
        <SecretInput
          id={inputId}
          aria-describedby={descriptionId}
          size="sm"
          className="min-w-0 flex-1"
          configured={secretConfigured}
          value=""
          onCommit={(next) => change(nextProviderConfigWithFieldValue(value, field, next))}
        />
        {secretConfigured ? (
          <ClearFieldButton
            field={field.label}
            onClick={() => change(nextProviderConfigWithFieldValue(value, field, ""))}
          />
        ) : null}
      </div>
    ) : (
      <ProviderSettingsTextInput
        field={field}
        value={shownText}
        invalid={attempt?.invalid === true}
        inputId={inputId}
        descriptionId={descriptionId}
        onCommit={commitText}
      />
    );

  return (
    <SettingsRow
      title={
        <>
          {field.control === "switch" ? (
            field.label
          ) : (
            <label htmlFor={inputId}>{field.label}</label>
          )}
          <SaveMark
            // Another client's write replaced the text that was not saved.
            status={isText && save.status === "failed" && attempt === null ? "idle" : save.status}
            onRetry={failedText === undefined ? undefined : () => commitText(failedText)}
          />
        </>
      }
      description={
        descriptionContent ? <span id={descriptionId}>{descriptionContent}</span> : undefined
      }
      control={control}
      managed={managedReason}
    />
  );
}

export function ProviderSettingsForm({
  definition,
  value,
  idPrefix,
  onChange,
  adding = false,
  managed,
  environmentId,
  part,
}: ProviderSettingsFormProps) {
  const resolve = useMessages();
  const fields = deriveProviderSettingsFields(definition, value ?? {}, resolve)
    .filter((field) => part === undefined || (field.signIn === true) === (part === "signIn"))
    .map((field) =>
      adding && definition.driverKind !== undefined
        ? newProviderField(
            definition.driverKind,
            field,
            managed?.keys.has(field.key) === true,
            resolve,
          )
        : field,
    );
  const isLocalAcp =
    part !== "signIn" &&
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(value, "source") === "local";

  if (fields.length === 0) {
    return null;
  }

  return (
    <>
      {fields.map((field) => (
        <ProviderSettingsFieldRow
          key={field.key}
          field={field}
          value={value}
          idPrefix={idPrefix}
          onChange={onChange}
          managedReason={managed?.keys.has(field.key) ? managed.reason : undefined}
          environmentId={environmentId}
        />
      ))}
      {isLocalAcp ? (
        <ProviderCommandArguments
          value={value}
          onChange={onChange}
          managedReason={managed?.keys.has("commandArgs") ? managed.reason : undefined}
        />
      ) : null}
    </>
  );
}
