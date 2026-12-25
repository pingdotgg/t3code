import type { ProviderInstanceEnvironmentVariable } from "@t3tools/contracts/providerInstance";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type { ProviderEnvironmentField } from "@t3tools/provider-core/client";
import { mSource, msg, type M } from "gt-i18n";

import { reconcileRowsDraft, type RowsDraft, seedRowsDraft } from "./providerSettingsForm.ts";

type Environment = ReadonlyArray<ProviderInstanceEnvironmentVariable>;

const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const ENVIRONMENT_VARIABLE_NAME_PLACEHOLDER = "VARIABLE_NAME";

let draftRowId = 0;
let savedRowId = 0;

export type EnvironmentDraftRow = {
  readonly id: string;
  readonly name: string;
  readonly value: ProviderInstanceEnvironmentVariable["value"];
  readonly sensitive: boolean;
  readonly valueRedacted?: boolean;
};

export type EnvironmentDraft = RowsDraft<Environment, EnvironmentDraftRow>;

export const makeEnvironmentDraftRow = (): EnvironmentDraftRow => ({
  id: `provider-env-${draftRowId++}`,
  name: "",
  value: "",
  sensitive: true,
});

// A blank row is skipped; any other row with a bad name, or a saved secret with no name, holds back every edit.
export function environmentRowBlocksPublish(row: EnvironmentDraftRow): boolean {
  const name = row.name.trim();
  if (ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) return false;
  return (
    name.length > 0 || row.value !== "" || row.sensitive !== true || row.valueRedacted === true
  );
}

// A reseed gives each variable the id of the next unclaimed row with its current name, so another
// tab's edit neither remounts a row mid-typing nor hands its typed value to another variable.
export function toEnvironmentDraftRows(
  environment: Environment,
  previousRows: ReadonlyArray<EnvironmentDraftRow> = [],
): ReadonlyArray<EnvironmentDraftRow> {
  const unclaimed = [...previousRows];
  return environment.map((variable) => {
    const match = unclaimed.findIndex((row) => row.name === variable.name);
    const [previous] = match < 0 ? [] : unclaimed.splice(match, 1);
    return {
      id: previous?.id ?? `saved-env-${savedRowId++}`,
      name: variable.name,
      value: variable.value,
      sensitive: variable.sensitive,
      ...(variable.valueRedacted !== undefined ? { valueRedacted: variable.valueRedacted } : {}),
    };
  });
}

function environmentValuesEqual(
  left: ProviderInstanceEnvironmentVariable["value"],
  right: ProviderInstanceEnvironmentVariable["value"],
): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.provider === right.provider && left.reference === right.reference;
}

function providerEnvironmentsEqual(left: Environment, right: Environment): boolean {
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

export const seedEnvironmentDraft = (environment: Environment): EnvironmentDraft =>
  seedRowsDraft(environment, toEnvironmentDraftRows);

/**
 * Follows the saved environment, keeping rows the server never acknowledged. A row named like a
 * provider's own field goes: that field holds the value now, and a kept row would overwrite it.
 */
export function reconcileEnvironmentDraft(
  stored: EnvironmentDraft,
  environment: Environment,
  fieldNames?: ReadonlySet<string>,
): EnvironmentDraft {
  const draft = reconcileRowsDraft(stored, environment, providerEnvironmentsEqual, (incoming) =>
    toEnvironmentDraftRows(incoming, stored.rows),
  );
  if (draft.rows === stored.rows) return draft;
  const acknowledged = new Set(stored.seen.map((variable) => variable.name));
  const unpublished = stored.rows.filter(
    (row) =>
      !acknowledged.has(row.name) &&
      !fieldNames?.has(row.name) &&
      !draft.rows.some((incoming) => incoming.name === row.name),
  );
  return unpublished.length > 0 ? { ...draft, rows: [...draft.rows, ...unpublished] } : draft;
}

/** The variables `rows` save, or null while a row holds the edit back. */
export function publishEnvironmentRows(
  rows: ReadonlyArray<EnvironmentDraftRow>,
): Environment | null {
  const published: ProviderInstanceEnvironmentVariable[] = [];
  for (const row of rows) {
    if (environmentRowBlocksPublish(row)) return null;
    const name = row.name.trim();
    if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) continue;
    const { id: _id, ...rest } = row;
    published.push({ ...rest, name });
  }
  return published;
}

/** Typing a value replaces the saved one, so the row no longer stands for a stored secret. */
export const patchEnvironmentRow = (
  row: EnvironmentDraftRow,
  patch: Partial<Omit<EnvironmentDraftRow, "id">>,
): EnvironmentDraftRow => ({
  ...row,
  ...patch,
  ...(patch.value !== undefined ? { valueRedacted: false } : {}),
});

export function withEnvironmentRowSecret(
  row: EnvironmentDraftRow,
  secret: SecretReference | undefined,
): EnvironmentDraftRow {
  const { valueRedacted: _valueRedacted, ...rest } = row;
  return { ...rest, value: secret ?? "" };
}

export interface EnvironmentVariableEdit {
  readonly name: string;
  readonly sensitive: boolean;
  /** Null keeps the saved value, which for a stored secret the client never sees. */
  readonly value: string | SecretReference | null;
}

export type EnvironmentVariableIssue = "name" | "duplicate" | "field" | "managed" | "changed";

export function environmentVariableIssueText(
  issue: EnvironmentVariableIssue,
  managedReason: string | undefined,
  resolve: M = mSource,
): string {
  switch (issue) {
    case "name":
      return resolve(
        msg("Use letters, numbers, and underscores for the name, and don't start with a number."),
      );
    case "duplicate":
      return resolve(msg("This provider already has a variable with that name."));
    case "field":
      return resolve(msg("This variable has its own field under Setup. Set it there."));
    case "changed":
      return resolve(msg("This variable was removed on another device."));
    case "managed":
      return managedReason ?? resolve(msg("Your organization manages this variable."));
  }
}

/**
 * Applies one variable's form. `original` is the variable as the form opened it, or null to add one;
 * `issue: "changed"` means it is no longer there.
 */
export function editProviderEnvironmentVariable(
  environment: Environment,
  original: ProviderInstanceEnvironmentVariable | null,
  edit: EnvironmentVariableEdit,
  reserved: {
    /** Variables with their own field, which this form does not list. */
    readonly fieldNames: ReadonlySet<string>;
    readonly managedNames?: ReadonlySet<string> | undefined;
  },
): { readonly environment: Environment } | { readonly issue: EnvironmentVariableIssue } {
  const rows = toEnvironmentDraftRows(environment);
  const index =
    original === null ? rows.length : rows.findIndex((row) => row.name === original.name);
  if (index < 0) return { issue: "changed" };
  const current = rows[index] ?? makeEnvironmentDraftRow();
  // A stored secret keeps its name and lock until its value is replaced.
  const keepsStoredSecret = edit.value === null && current.valueRedacted === true;
  const name = keepsStoredSecret ? current.name : edit.name.trim();
  if (!ENVIRONMENT_VARIABLE_NAME_PATTERN.test(name)) return { issue: "name" };
  if (reserved.managedNames?.has(name)) return { issue: "managed" };
  if (reserved.fieldNames.has(name)) return { issue: "field" };
  if (rows.some((row, at) => at !== index && row.name === name)) return { issue: "duplicate" };
  const next = keepsStoredSecret
    ? current
    : isSecretReference(edit.value)
      ? withEnvironmentRowSecret({ ...current, name, sensitive: true }, edit.value)
      : patchEnvironmentRow(current, {
          name,
          sensitive: edit.sensitive,
          ...(edit.value === null ? {} : { value: edit.value }),
        });
  const published = publishEnvironmentRows([
    ...rows.slice(0, index),
    next,
    ...rows.slice(index + 1),
  ]);
  return published === null ? { issue: "name" } : { environment: published };
}

export function providerEnvironmentWithoutNames(
  environment: Environment | undefined,
  names: ReadonlySet<string>,
): Environment {
  return (environment ?? []).filter((variable) => !names.has(variable.name));
}

export function nextProviderEnvironmentWithFieldValue(
  environment: Environment | undefined,
  field: ProviderEnvironmentField,
  value: string,
): Environment {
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
  environment: Environment | undefined,
  field: ProviderEnvironmentField,
  secret: SecretReference | undefined,
): Environment {
  const others = providerEnvironmentWithoutNames(environment, new Set([field.name]));
  return secret === undefined
    ? others
    : [...others, { name: field.name, value: secret, sensitive: true }];
}
