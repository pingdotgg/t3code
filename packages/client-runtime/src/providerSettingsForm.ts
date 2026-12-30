import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
  isSecretSetting,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormControl,
  type ProviderSettingsFormOption,
  type ProviderSettingsFormSchemaAnnotation,
} from "@t3tools/contracts/settings";
import { acceptsSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { mSource, msg, type M, type Msg } from "gt-i18n";

import { type ArgumentRow, newArgumentRow } from "./argumentRows.ts";

export type SettingsFormDefinition = Pick<ProviderClientDefinition, "settingsSchema"> & {
  readonly driverKind?: ProviderClientDefinition["driverKind"];
};

export interface ProviderSettingsFieldModel {
  readonly key: string;
  readonly control: ProviderSettingsFormControl;
  readonly label: string;
  readonly description?: string | undefined;
  readonly descriptionLink?: ProviderSettingsFormAnnotation["descriptionLink"];
  readonly placeholder?: string | undefined;
  readonly clearWhenEmpty: "omit" | "persist";
  /** Holds a short value such as a number, not a path or an address. */
  readonly short?: boolean | undefined;
  /** Decides how the provider signs in. */
  readonly signIn?: boolean | undefined;
  /** Kept in the server's secret store: a saved value arrives as `SECRET_REDACTED` and never shows. */
  readonly secret?: boolean | undefined;
  /** Typed `SettingsSecretValue`: may name a secret provider reference instead of a value. */
  readonly acceptsSecretReference?: boolean | undefined;
  readonly defaultBooleanValue?: boolean | undefined;
  /** Whether the field's schema decodes a typed string; one it rejects is never stored. */
  readonly accepts?: ((value: string) => boolean) | undefined;
  /** Decodes a typed string through the field's schema so saved values match what the server reads. */
  readonly normalize?: ((value: string) => string) | undefined;

  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
}

function titleizeFieldKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

function readFieldAnnotations(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
) {
  return Schema.resolveAnnotationsKey(fieldSchema) ?? Schema.resolveAnnotations(fieldSchema);
}

function readFieldAnnotationString(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
  key: "title" | "description",
): string | undefined {
  const annotations = readFieldAnnotations(fieldSchema);
  const value = annotations?.[key];
  return typeof value === "string" ? value : undefined;
}

function readProviderSettingsFormAnnotation(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): ProviderSettingsFormAnnotation {
  const annotation = readFieldAnnotations(fieldSchema)?.providerSettingsForm;
  return annotation ?? {};
}

function readProviderSettingsFormSchemaAnnotation(
  definition: SettingsFormDefinition,
): ProviderSettingsFormSchemaAnnotation {
  return Schema.resolveAnnotations(definition.settingsSchema)?.providerSettingsFormSchema ?? {};
}

function readFieldBooleanDefault(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): boolean | undefined {
  const decodeDefault = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
  const decoded = decodeDefault(undefined);
  return Option.isSome(decoded) && typeof decoded.value === "boolean" ? decoded.value : undefined;
}

function fieldStringCodec(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): {
  readonly accepts: (value: string) => boolean;
  readonly normalize: (value: string) => string;
} {
  const decode = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
  return {
    accepts: (value) => Option.isSome(decode(value)),
    normalize: (value) => {
      const decoded = decode(value);
      return Option.isSome(decoded) && typeof decoded.value === "string" ? decoded.value : value;
    },
  };
}

// Field text authored in contracts and the provider and source-control packages, which the server
// also imports. Keyed by that English; text not listed here shows as authored.
const PACKAGE_FIELD_TEXT: ReadonlyMap<string, string | Msg> = new Map([
  ["Command", msg({ context: "settings field, the program a provider runs" })`Command`],
  ["Config folder", msg("Config folder")],
  ["Account folder", msg("Account folder")],
  ["Launch arguments", msg("Launch arguments")],
  ["Auto-compact after", msg("Auto-compact after")],
  ["Compact idle threads", msg("Compact idle threads")],
  ["Sign-in method", msg("Sign-in method")],
  ["API key", msg("API key")],
  ["Google Cloud project", msg("Google Cloud project")],
  ["Google Cloud region", msg("Google Cloud region")],
  ["Agent source", msg("Agent source")],
  ["Agent ID", msg("Agent ID")],
  ["Server URL", msg("Server URL")],
  ["Server password", msg("Server password")],
  ["Access token", msg("Access token")],
  ["HTTP access token", msg("HTTP access token")],
  ["Atlassian account email", msg("Atlassian account email")],
  ["API token", msg("API token")],
  ["Token", msg({ context: "settings field, an access token" })`Token`],
  ["Program to run, as a name or a full path.", msg("Program to run, as a name or a full path.")],
  [
    "Where Codex keeps its settings, sign-in and sessions. Sets CODEX_HOME.",
    msg("Where Codex keeps its settings, sign-in and sessions. Sets CODEX_HOME."),
  ],
  [
    "Where Claude keeps its settings, sign-in and sessions. Sets CLAUDE_CONFIG_DIR.",
    msg("Where Claude keeps its settings, sign-in and sessions. Sets CLAUDE_CONFIG_DIR."),
  ],
  ["Separate sign-in for a second account.", msg("Separate sign-in for a second account.")],
  ["Extra arguments for codex app-server.", msg("Extra arguments for codex app-server.")],
  ["Extra arguments for claude.", msg("Extra arguments for claude.")],
  ["From 100,000 to 1,000,000 tokens.", msg("From 100,000 to 1,000,000 tokens.")],
  ["For idle threads over 200,000 tokens.", msg("For idle threads over 200,000 tokens.")],
  ["API key and Agent Platform charge per use.", msg("API key and Agent Platform charge per use.")],
  ["Gemini or Vertex AI express key.", msg("Gemini or Vertex AI express key.")],
  ["The project's ID, not its name.", msg("The project's ID, not its name.")],
  ["Needed together with the project.", msg("Needed together with the project.")],
  ["From the ACP Registry, such as devin.", msg("From the ACP Registry, such as devin.")],
  ["Runs instead of the registry's program.", msg("Runs instead of the registry's program.")],
  ["ID of a sign-in method the agent offers.", msg("ID of a sign-in method the agent offers.")],
  ["Leave empty and T3 Code starts one.", msg("Leave empty and T3 Code starts one.")],
  ["Only if that server asks for one.", msg("Only if that server asks for one.")],
  ["Extra arguments for pi --mode rpc.", msg("Extra arguments for pi --mode rpc.")],
  ["Needs Kiro Pro or higher.", msg("Needs Kiro Pro or higher.")],
  ["Use API key", msg("Use API key")],
  ["Use GitHub token", msg("Use GitHub token")],
  ["Sign in, or use an API key.", msg("Sign in, or use an API key.")],
  ["Sign in, or use a GitHub token.", msg("Sign in, or use a GitHub token.")],
  ["Paste API key", msg("Paste API key")],
  ["GitHub token", msg("GitHub token")],
  ["Paste token", msg("Paste token")],
  [
    "Scoped to one repository, project, or workspace. Create it in that item's Bitbucket settings.",
    msg(
      "Scoped to one repository, project, or workspace. Create it in that item's Bitbucket settings.",
    ),
  ],
  [
    "With an API token instead of an access token.",
    msg("With an API token instead of an access token."),
  ],
  [
    "Reaches every repository your Atlassian account can.",
    msg("Reaches every repository your Atlassian account can."),
  ],
  ["Create an API token", msg("Create an API token")],
  [
    "The address you open Bitbucket at, including any path below the host.",
    msg("The address you open Bitbucket at, including any path below the host."),
  ],
  [
    "Create it in Bitbucket under Manage account → HTTP access tokens, with write access to repositories.",
    msg(
      "Create it in Bitbucket under Manage account → HTTP access tokens, with write access to repositories.",
    ),
  ],
  [
    "A git.cafe token, used before CAFE_TOKEN and the cafe login, so GitCafe works without the CLI signed in.",
    msg(
      "A git.cafe token, used before CAFE_TOKEN and the cafe login, so GitCafe works without the CLI signed in.",
    ),
  ],
  ["e.g. --chrome", msg("e.g. --chrome")],
  ["e.g. 300000", msg("e.g. 300000")],
  ["Optional", msg({ context: "placeholder of an optional settings field" })`Optional`],
  ["Automatic", msg({ context: "placeholder, chosen automatically when empty" })`Automatic`],
  ["Registry default", msg("Registry default")],
  ["When you return", msg("When you return")],
  ["Before the cache expires (beta)", msg("Before the cache expires (beta)")],
  ["Never", msg({ context: "option, never compact idle threads" })`Never`],
  ["Use default", msg("Use default")],
  ["Google account", msg("Google account")],
  ["Gemini API key", msg("Gemini API key")],
  ["Local command", msg("Local command")],
]);

/** The translated copy of a label, description or placeholder a provider package authored. */
export function packageFieldText(text: string, resolve: M): string {
  const entry = PACKAGE_FIELD_TEXT.get(text);
  return entry === undefined ? text : resolve(entry);
}

/** An unset select shows, and acts as, its first option. */
export function readSelectValue(
  config: unknown,
  key: string,
  options: ReadonlyArray<ProviderSettingsFormOption> | undefined,
): string {
  return readProviderConfigString(config, key) || (options?.[0]?.value ?? "");
}

function hasConfiguredValue(config: unknown, key: string): boolean {
  if (config === null || typeof config !== "object") return false;
  const value = (config as Record<string, unknown>)[key];
  return value !== undefined && value !== "";
}

/**
 * Without a `value`, lists every field. With one, a `visibleWhen` field is hidden only while empty:
 * a leftover value still reaches the server, so it stays visible and clearable.
 */
export function deriveProviderSettingsFields(
  definition: SettingsFormDefinition,
  value?: unknown,
  resolve: M = mSource,
): ReadonlyArray<ProviderSettingsFieldModel> {
  const isLocalAcp =
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(value, "source") === "local";
  const schemaAnnotation = readProviderSettingsFormSchemaAnnotation(definition);
  const orderedKeys = new Map(
    (schemaAnnotation.order ?? []).map((key, index) => [key, index] as const),
  );
  const orderFallbackOffset = orderedKeys.size;

  const entries = Object.keys(definition.settingsSchema.fields).map((key, index) => ({
    key,
    order: orderedKeys.get(key) ?? orderFallbackOffset + index,
  }));
  return entries
    .sort((left, right) => left.order - right.order)
    .flatMap(({ key }) => {
      const fieldSchema = definition.settingsSchema.fields[key]!;
      const formAnnotation = readProviderSettingsFormAnnotation(fieldSchema);
      if (formAnnotation.hidden) return [];
      const visibleWhen = formAnnotation.visibleWhen;
      const controller =
        visibleWhen === undefined ? undefined : definition.settingsSchema.fields[visibleWhen.field];
      if (
        visibleWhen !== undefined &&
        value !== undefined &&
        !hasConfiguredValue(value, key) &&
        !visibleWhen.values.includes(
          readSelectValue(
            value,
            visibleWhen.field,
            controller && readProviderSettingsFormAnnotation(controller).options,
          ),
        )
      ) {
        return [];
      }
      if (isLocalAcp && key !== "source" && key !== "commandPath") return [];

      const annotatedTitle = readFieldAnnotationString(fieldSchema, "title");
      const annotatedDescription = readFieldAnnotationString(fieldSchema, "description");
      const stringCodec = fieldStringCodec(fieldSchema);
      return [
        {
          key,
          control: formAnnotation.control ?? "text",
          label:
            isLocalAcp && key === "commandPath"
              ? packageFieldText("Command", resolve)
              : annotatedTitle !== undefined
                ? packageFieldText(annotatedTitle, resolve)
                : titleizeFieldKey(key),
          ...(isLocalAcp && key === "commandPath"
            ? { description: resolve(msg("Program to run, as a name or a full path.")) }
            : annotatedDescription !== undefined
              ? { description: packageFieldText(annotatedDescription, resolve) }
              : {}),
          ...(isLocalAcp && key === "commandPath"
            ? { placeholder: resolve(msg("e.g. dsh")) }
            : formAnnotation.placeholder !== undefined
              ? { placeholder: packageFieldText(formAnnotation.placeholder, resolve) }
              : {}),
          clearWhenEmpty: formAnnotation.clearWhenEmpty ?? "omit",
          ...(formAnnotation.short ? { short: true } : {}),
          ...(formAnnotation.signIn ? { signIn: true } : {}),
          ...(formAnnotation.descriptionLink
            ? {
                descriptionLink: {
                  label: packageFieldText(formAnnotation.descriptionLink.label, resolve),
                  href: formAnnotation.descriptionLink.href,
                },
              }
            : {}),
          ...(isSecretSetting(fieldSchema) ? { secret: true } : {}),
          ...(acceptsSecretReference(fieldSchema) ? { acceptsSecretReference: true } : {}),
          ...(formAnnotation.control === "switch"
            ? { defaultBooleanValue: readFieldBooleanDefault(fieldSchema) }
            : {}),
          accepts: stringCodec.accepts,
          normalize: stringCodec.normalize,
          ...(formAnnotation.control === "select" && formAnnotation.options
            ? {
                options: formAnnotation.options.map((option) => ({
                  ...option,
                  label: packageFieldText(option.label, resolve),
                })),
              }
            : {}),
        } satisfies ProviderSettingsFieldModel,
      ];
    });
}

/**
 * Editable rows seeded from a configured value. `seen` is the value the rows
 * were last reconciled against; `lastPublished` is what the rows last sent to
 * the owner, so its echo does not reseed rows (and drop their ids) mid-edit.
 */
export interface RowsDraft<V, R> {
  readonly rows: ReadonlyArray<R>;
  readonly seen: V;
  readonly lastPublished: V | undefined;
}

export function seedRowsDraft<V, R>(
  value: V,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  return { rows: toRows(value), seen: value, lastPublished: undefined };
}

/** Reseeds the rows when the configured value changes from outside this editor. */
export function reconcileRowsDraft<V, R>(
  draft: RowsDraft<V, R>,
  incoming: V,
  equal: (left: V, right: V) => boolean,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  if (draft.seen === incoming || equal(draft.seen, incoming)) return draft;
  const echo = draft.lastPublished !== undefined && equal(draft.lastPublished, incoming);
  return { rows: echo ? draft.rows : toRows(incoming), seen: incoming, lastPublished: undefined };
}

// A reseed keeps the id of the next unclaimed row with the same value, so another tab's edit
// does not remount a row mid-typing and drop what it holds. A value that lost copies remounts:
// nothing says which copy went, so a deleted row's unfinished edit must not land on a survivor.
export function toCommandArgumentRows(
  args: ReadonlyArray<string>,
  previousRows: ReadonlyArray<ArgumentRow> = [],
) {
  const count = (values: ReadonlyArray<string>, value: string) =>
    values.filter((candidate) => candidate === value).length;
  const previousValues = previousRows.map((row) => row.value);
  const unclaimed = previousRows.filter(
    (row) => count(previousValues, row.value) <= count(args, row.value),
  );
  return args.map((value) => {
    const match = unclaimed.findIndex((row) => row.value === value);
    const [previous] = match < 0 ? [] : unclaimed.splice(match, 1);
    return previous === undefined ? newArgumentRow(value) : { id: previous.id, value };
  });
}

export function configuredCommandArgs(value: unknown) {
  const configured =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>).commandArgs
      : undefined;
  return Array.isArray(configured)
    ? configured.filter((argument): argument is string => typeof argument === "string")
    : [];
}

export function readProviderConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== "object") return "";
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

export function readProviderConfigBoolean(
  config: unknown,
  key: string,
  defaultValue = false,
): boolean {
  if (config === null || typeof config !== "object") return defaultValue;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : defaultValue;
}

export function nextProviderConfigWithFieldValue(
  config: unknown,
  field: ProviderSettingsFieldModel,
  value: string | boolean | SecretReference,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> =
    config !== null && typeof config === "object" ? { ...(config as Record<string, unknown>) } : {};

  if (typeof value === "object") {
    base[field.key] = value;
    return base;
  }

  if (typeof value === "boolean") {
    const emptyBooleanValue = field.defaultBooleanValue ?? false;
    if (field.clearWhenEmpty === "omit" && value === emptyBooleanValue) {
      delete base[field.key];
    } else {
      base[field.key] = value;
    }
    return Object.keys(base).length > 0 ? base : undefined;
  }

  const trimmed = value.trim();
  if (field.clearWhenEmpty === "omit" && trimmed.length === 0) {
    delete base[field.key];
  } else if (field.accepts?.(value) !== false) {
    base[field.key] = field.normalize ? field.normalize(value) : value;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}
