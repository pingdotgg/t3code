import { codexConnectionMode } from "@t3tools/shared/codexByok";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  acceptsSecretReference,
  isSecretReference,
  isSecretSetting,
  type EnvironmentId,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormControl,
  type ProviderSettingsFormOption,
  type ProviderSettingsFormSchemaAnnotation,
  type SecretReference,
} from "@t3tools/contracts";
import { mSource, msg, T, useGT, useMessages, type Msg } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { Button, InlineButton } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { SecretInput } from "./SecretInput";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";

export type SettingsFormDefinition = Pick<ProviderClientDefinition, "settingsSchema"> & {
  readonly driverKind?: ProviderClientDefinition["driverKind"];
};
import { SettingsRow } from "./settingsLayout";

export interface ProviderSettingsFieldModel {
  readonly key: string;
  readonly control: ProviderSettingsFormControl;
  readonly label: string;
  readonly description?: string | undefined;
  readonly descriptionLink?: ProviderSettingsFormAnnotation["descriptionLink"];
  readonly placeholder?: string | undefined;
  readonly clearWhenEmpty: "omit" | "persist";
  readonly preserveWhitespace?: boolean | undefined;
  readonly layout?: "inline" | "stacked" | undefined;
  readonly font?: "mono" | undefined;
  /** Kept in the server's secret store: a saved value arrives as `SECRET_REDACTED` and never shows. */
  readonly secret?: boolean | undefined;
  /** Typed `SettingsSecretValue`: may name a secret provider reference instead of a value. */
  readonly acceptsSecretReference?: boolean | undefined;
  readonly defaultBooleanValue?: boolean | undefined;
  /** Whether the field's schema decodes a typed string; one it rejects is never stored. */
  readonly accepts?: ((value: string) => boolean) | undefined;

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

function fieldAcceptsString(
  fieldSchema: ProviderClientDefinition["settingsSchema"]["fields"][string],
): (value: string) => boolean {
  const decode = Schema.decodeUnknownOption(fieldSchema as Schema.Decoder<unknown>);
  return (value) => Option.isSome(decode(value));
}

// Field text authored in contracts and the provider and source-control packages, which the server
// also imports. Keyed by that English; text not listed here shows as authored.
const PACKAGE_FIELD_TEXT: ReadonlyMap<string, string | Msg> = new Map([
  ["Binary path", msg("Binary path")],
  ["CODEX_HOME path", msg("CODEX_HOME path")],
  ["Shadow home path", msg("Shadow home path")],
  ["Launch arguments", msg("Launch arguments")],
  ["CLAUDE_CONFIG_DIR path", msg("CLAUDE_CONFIG_DIR path")],
  ["Auto-compact after", msg("Auto-compact after")],
  ["Compact idle threads", msg("Compact idle threads")],
  ["Sign-in method", msg("Sign-in method")],
  ["API key", msg("API key")],
  ["GCP project", msg("GCP project")],
  ["GCP location", msg("GCP location")],
  ["ACP source", msg("ACP source")],
  ["Registry agent ID", msg("Registry agent ID")],
  ["Executable override", msg("Executable override")],
  ["Authentication method", msg("Authentication method")],
  ["Model name regex", msg("Model name regex")],
  ["Model name replacement", msg("Model name replacement")],
  ["Server URL", msg("Server URL")],
  ["Server password", msg("Server password")],
  ["Access token", msg("Access token")],
  ["Atlassian account email", msg("Atlassian account email")],
  ["API token", msg("API token")],
  ["Token", msg({ context: "settings field, an access token" })`Token`],
  [
    "Path to the Codex binary used by this instance.",
    msg("Path to the Codex binary used by this instance."),
  ],
  ["Custom Codex home and config directory.", msg("Custom Codex home and config directory.")],
  [
    "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    msg(
      "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
    ),
  ],
  [
    "Additional CLI arguments passed to codex app-server on session start.",
    msg("Additional CLI arguments passed to codex app-server on session start."),
  ],
  [
    "Path to the Claude binary used by this instance.",
    msg("Path to the Claude binary used by this instance."),
  ],
  [
    "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
    msg("Custom Claude home and config directory. Keeps .claude.json and .claude separate."),
  ],
  [
    "Additional CLI arguments passed on session start.",
    msg("Additional CLI arguments passed on session start."),
  ],
  [
    "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
    msg("Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default."),
  ],
  [
    "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    msg(
      "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
    ),
  ],
  [
    "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    msg(
      "Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
    ),
  ],
  [
    "Gemini or Vertex AI express key. Stored separately on the host.",
    msg("Gemini or Vertex AI express key. Stored separately on the host."),
  ],
  [
    "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
    msg("Required for Gemini Enterprise. Agent Platform uses it when no API key is set."),
  ],
  [
    "Region for Gemini Enterprise or Agent Platform.",
    msg("Region for Gemini Enterprise or Agent Platform."),
  ],
  [
    "Custom ACP executable. Leave empty to select automatically.",
    msg("Custom ACP executable. Leave empty to select automatically."),
  ],
  [
    "Agent identifier from the official ACP Registry, for example 'devin'.",
    msg("Agent identifier from the official ACP Registry, for example 'devin'."),
  ],
  [
    "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    msg(
      "Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.",
    ),
  ],
  [
    "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    msg(
      "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
    ),
  ],
  [
    "Optional regex matched against discovered model names to rewrite them in the UI (model IDs stay unchanged). Supports plain patterns or /pattern/flags.",
    msg(
      "Optional regex matched against discovered model names to rewrite them in the UI (model IDs stay unchanged). Supports plain patterns or /pattern/flags.",
    ),
  ],
  [
    "Replacement text for matches of Model name regex (supports $1, $2 capture groups). Leave empty to strip matched text.",
    msg(
      "Replacement text for matches of Model name regex (supports $1, $2 capture groups). Leave empty to strip matched text.",
    ),
  ],
  [
    "Path to the fx binary. All fx instances on this machine share its fx login.",
    msg("Path to the fx binary. All fx instances on this machine share its fx login."),
  ],
  ["Path to the Kiro CLI binary.", msg("Path to the Kiro CLI binary.")],
  [
    "Path to the Muse Code binary on this environment. Sign in with muse login on that host.",
    msg("Path to the Muse Code binary on this environment. Sign in with muse login on that host."),
  ],
  ["Path to the OpenCode binary.", msg("Path to the OpenCode binary.")],
  [
    "Leave blank to let T3 Code spawn the server when needed.",
    msg("Leave blank to let T3 Code spawn the server when needed."),
  ],
  ["Stored separately on the host.", msg("Stored separately on the host.")],
  ["Path to the Pi coding agent binary.", msg("Path to the Pi coding agent binary.")],
  [
    "Additional CLI arguments passed to pi --mode rpc on session start.",
    msg("Additional CLI arguments passed to pi --mode rpc on session start."),
  ],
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
  [
    "e.g. ^Fireworks:\\s*accounts/fireworks/models/",
    msg("e.g. ^Fireworks:\\s*accounts/fireworks/models/"),
  ],
  ["Leave empty to strip", msg("Leave empty to strip")],
]);

function packageFieldText(text: string, resolve: MessageResolver): string {
  const entry = PACKAGE_FIELD_TEXT.get(text);
  return entry === undefined ? text : resolve(entry);
}

/** An unset select shows, and acts as, its first option. */
function readSelectValue(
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
  resolve: MessageResolver = mSource,
): ReadonlyArray<ProviderSettingsFieldModel> {
  const isLocalAcp =
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(value, "source") === "local";
  const schemaAnnotation = readProviderSettingsFormSchemaAnnotation(definition);
  const orderedKeys = new Map(
    (schemaAnnotation.order ?? []).map((key, index) => [key, index] as const),
  );
  const orderFallbackOffset = orderedKeys.size;

  return Object.keys(definition.settingsSchema.fields)
    .map((key, index) => ({ key, index }))
    .toSorted((left, right) => {
      return (
        (orderedKeys.get(left.key) ?? orderFallbackOffset + left.index) -
        (orderedKeys.get(right.key) ?? orderFallbackOffset + right.index)
      );
    })
    .flatMap(({ key }) => {
      const fieldSchema = definition.settingsSchema.fields[key]!;
      const formAnnotation = readProviderSettingsFormAnnotation(fieldSchema);
      if (formAnnotation.hidden) return [];
      if (
        definition.driverKind === "claudeAgent" &&
        key === "binaryPath" &&
        readProviderConfigString(value, "setupMode") === "managed"
      )
        return [];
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
      if (
        isLocalAcp &&
        key !== "source" &&
        key !== "commandPath" &&
        key !== "modelNamePattern" &&
        key !== "modelNameReplacement"
      ) {
        return [];
      }

      const annotatedTitle = readFieldAnnotationString(fieldSchema, "title");
      const annotatedDescription = readFieldAnnotationString(fieldSchema, "description");
      return [
        {
          key,
          control: formAnnotation.control ?? "text",
          label:
            isLocalAcp && key === "commandPath"
              ? resolve(msg("Executable"))
              : annotatedTitle !== undefined
                ? packageFieldText(annotatedTitle, resolve)
                : titleizeFieldKey(key),
          ...(isLocalAcp && key === "commandPath"
            ? { description: resolve(msg("Executable name or path on this environment.")) }
            : annotatedDescription !== undefined
              ? { description: packageFieldText(annotatedDescription, resolve) }
              : {}),
          ...(isLocalAcp && key === "commandPath"
            ? { placeholder: resolve(msg("e.g. dsh")) }
            : formAnnotation.placeholder !== undefined
              ? { placeholder: packageFieldText(formAnnotation.placeholder, resolve) }
              : {}),
          clearWhenEmpty: formAnnotation.clearWhenEmpty ?? "omit",
          ...(formAnnotation.preserveWhitespace ? { preserveWhitespace: true } : {}),
          ...(formAnnotation.layout ? { layout: formAnnotation.layout } : {}),
          ...(formAnnotation.font ? { font: formAnnotation.font } : {}),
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
          accepts: fieldAcceptsString(fieldSchema),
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

let commandArgumentDraftId = 0;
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

const makeCommandArgumentDraftRow = (value: string) => ({
  id: `provider-argument-${commandArgumentDraftId++}`,
  value,
});

// A reseed keeps the id of the next unclaimed row with the same value, so another tab's edit
// does not remount a row mid-typing and drop what it holds. A value that lost copies remounts:
// nothing says which copy went, so a deleted row's unfinished edit must not land on a survivor.
export function toCommandArgumentRows(
  args: ReadonlyArray<string>,
  previousRows: ReadonlyArray<{ readonly id: string; readonly value: string }> = [],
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
    return previous === undefined ? makeCommandArgumentDraftRow(value) : { id: previous.id, value };
  });
}

function commandArgumentsEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  return left.length === right.length && left.every((argument, index) => argument === right[index]);
}

function configuredCommandArgs(value: ProviderSettingsFormProps["value"]) {
  const configured =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>).commandArgs
      : undefined;
  return Array.isArray(configured)
    ? configured.filter((argument): argument is string => typeof argument === "string")
    : [];
}

function ProviderCommandArguments({
  value,
  onEdit,
  managedReason,
}: {
  readonly value: ProviderSettingsFormProps["value"];
  readonly onEdit: (apply: (current: unknown) => Record<string, unknown> | undefined) => void;
  readonly managedReason: string | undefined;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const args = configuredCommandArgs(value);
  const [storedDraft, setDraft] = useState(() => seedRowsDraft(args, toCommandArgumentRows));
  const draft = reconcileRowsDraft(storedDraft, args, commandArgumentsEqual, (incoming) =>
    toCommandArgumentRows(incoming, storedDraft.rows),
  );
  if (draft !== storedDraft) setDraft(draft);
  const rows = draft.rows;

  const updateArguments = (nextRows: typeof rows) => {
    const next = nextRows.map((row) => row.value);
    setDraft({ rows: nextRows, seen: draft.seen, lastPublished: next });
    onEdit((current) => {
      const config =
        current !== null && typeof current === "object"
          ? { ...(current as Record<string, unknown>) }
          : {};
      return { ...config, commandArgs: next };
    });
  };

  return (
    <SettingsRow
      title={t("Arguments")}
      description={t("One literal argument per row, in launch order.")}
      managed={managedReason}
      control={
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => updateArguments([...rows, makeCommandArgumentDraftRow("")])}
        >
          <PlusIcon />
          {t("Add argument")}
        </Button>
      }
    >
      {rows.length > 0 ? (
        <div className="mt-3 min-w-0 space-y-2 pb-2">
          {rows.map((argument, index) =>
            managedReason !== undefined ? (
              <code key={argument.id} className="block min-w-0 truncate text-xs">
                {argument.value}
              </code>
            ) : (
              <div key={argument.id} className="flex min-w-0 items-center gap-1.5">
                <DraftInput
                  size="sm"
                  font="mono"
                  value={argument.value}
                  onCommit={(next) =>
                    updateArguments(
                      rows.map((current) =>
                        current.id === argument.id ? { ...current, value: next } : current,
                      ),
                    )
                  }
                  aria-label={gt`Argument ${{ number: index + 1 }}`}
                  spellCheck={false}
                />
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-destructive"
                  onClick={() =>
                    updateArguments(rows.filter((current) => current.id !== argument.id))
                  }
                  aria-label={gt`Remove argument ${{ number: index + 1 }}`}
                >
                  <XIcon />
                </Button>
              </div>
            ),
          )}
        </div>
      ) : null}
    </SettingsRow>
  );
}

function readProviderConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== "object") return "";
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function readProviderConfigBoolean(config: unknown, key: string, defaultValue = false): boolean {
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

  const isEmpty = field.preserveWhitespace ? value.length === 0 : value.trim().length === 0;
  if (field.clearWhenEmpty === "omit" && isEmpty) {
    delete base[field.key];
  } else if (field.accepts?.(value) !== false) {
    base[field.key] = value;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

interface ProviderSettingsFormProps {
  readonly definition: SettingsFormDefinition;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: "card" | "dialog" | "settings";
  readonly onChange: (nextConfig: Record<string, unknown> | undefined) => void | Promise<unknown>;
  /** Config keys an administrator's policy pins, shown inert with the reason. */
  readonly managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
  /** Where the secret providers offered for `SettingsSecretValue` fields are configured. */
  readonly environmentId?: EnvironmentId | undefined;
}

type ProviderSettingsFieldValue = string | boolean | SecretReference;
type ProviderConfigUpdater = (current: unknown) => Record<string, unknown> | undefined;

let pendingConfigEditId = 0;
const nextPendingConfigEditId = () => ++pendingConfigEditId;

/**
 * A stable key for a provider config. Plain-object keys are sorted and `undefined` properties are
 * dropped, and `undefined` and an empty plain object share the key `"{}"`. The server can echo the
 * same config with a different key order or an omitted empty object; neither is a real change.
 */
export function canonicalProviderConfigKey(value: unknown): string {
  // Only the root collapses with `{}`; inside arrays and objects, `undefined` keeps JSON meaning.
  if (value === undefined) return "{}";
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === "object") {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        const entry = (input as Record<string, unknown>)[key];
        if (entry === undefined) continue;
        result[key] = normalize(entry);
      }
      return result;
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

export interface PendingConfigEdit {
  readonly id: number;
  readonly scope: string;
  /** The canonical config key the server will echo once this edit lands. */
  readonly expectedKey: string;
  readonly settled: boolean;
  /** Another writer changed the config first, so this edit's echo may never come. */
  readonly raced?: true;
  readonly apply: ProviderConfigUpdater;
}

export interface PendingConfigState {
  readonly scope: string;
  readonly storedKey: string;
  readonly edits: ReadonlyArray<PendingConfigEdit>;
}

/**
 * Drops edits the stored config has echoed. An echo settles its edit and every one before it, so a
 * later in-flight edit survives even after its save replied; any other change means another writer
 * moved the config and our in-flight echoes may never arrive.
 */
export function reconcilePendingConfigState(
  state: PendingConfigState,
  scope: string,
  storedKey: string,
): PendingConfigState {
  if (state.scope !== scope) return { scope, storedKey, edits: [] };
  if (state.storedKey === storedKey) return state;
  const echoed = state.edits.findLastIndex((edit) => edit.expectedKey === storedKey);
  if (echoed >= 0) return { scope, storedKey, edits: state.edits.slice(echoed + 1) };
  return {
    scope,
    storedKey,
    edits: state.edits.flatMap((edit) => (edit.settled ? [] : [{ ...edit, raced: true as const }])),
  };
}

/** A failed or raced edit is dropped; a successful one waits for its echo. */
export function settlePendingConfigEdit(
  edits: ReadonlyArray<PendingConfigEdit>,
  id: number,
  saved: boolean,
): ReadonlyArray<PendingConfigEdit> {
  if (!edits.some((edit) => edit.id === id)) return edits;
  return edits.flatMap((edit) =>
    edit.id !== id ? [edit] : saved && !edit.raced ? [{ ...edit, settled: true }] : [],
  );
}

function applyPendingConfigEdits(value: unknown, edits: ReadonlyArray<PendingConfigEdit>): unknown {
  return edits.reduce<unknown>((current, edit) => edit.apply(current), value);
}

function SecretSettingsControl({
  field,
  value,
  inputId,
  descriptionId,
  environmentId,
  onFieldChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly onFieldChange: (nextValue: ProviderSettingsFieldValue) => void;
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const saved =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[field.key]
      : undefined;
  const reference = isSecretReference(saved) ? saved : undefined;
  const configured = reference !== undefined || (typeof saved === "string" && saved.length > 0);
  return (
    <div className="flex w-full min-w-0 items-start gap-2 @min-[32rem]/settings-row:w-80">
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
        onCommit={(next) => onFieldChange(next)}
        onSecretChange={(secret) => onFieldChange(secret ?? "")}
      />
      {configured ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost-destructive"
          onClick={() => onFieldChange("")}
          aria-label={gt`Clear ${{ field: field.label }}`}
        >
          <XIcon className="size-3.5" />
        </Button>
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
  onFieldChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly size: "sm" | "xs";
  readonly className?: string | undefined;
  readonly onFieldChange: (nextValue: ProviderSettingsFieldValue) => void;
}) {
  const t = useUiTranslation();
  const options = field.options ?? [];
  const fallback = options[0]?.value ?? "";
  const current = readSelectValue(value, field.key, options);
  const label = options.find((option) => option.value === current)?.label ?? current;
  return (
    <Select
      value={current}
      onValueChange={(next) => {
        if (typeof next !== "string") return;
        onFieldChange(next === fallback ? "" : next);
      }}
    >
      <SelectTrigger id={inputId} size={size} className={className} aria-label={t(field.label)}>
        <SelectValue>{t(label)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {t(option.label)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ProviderSettingsTextInput({
  field,
  value,
  inputId,
  descriptionId,
  onFieldChange,
}: {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly inputId: string;
  readonly descriptionId: string | undefined;
  readonly onFieldChange: (nextValue: ProviderSettingsFieldValue) => void;
}) {
  const persisted = readProviderConfigString(value, field.key);
  const [rejectedState, setRejectedState] = useState<{
    readonly persisted: string;
    readonly value: string;
  } | null>(null);
  const rejected =
    rejectedState !== null && rejectedState.persisted === persisted ? rejectedState.value : null;
  if (rejectedState !== null && rejected === null) {
    setRejectedState(null);
  }
  return (
    <div
      className={cn(
        "flex w-full min-w-0 flex-col gap-1",
        field.layout !== "stacked" && "@min-[32rem]/settings-row:w-72",
      )}
    >
      <DraftInput
        id={inputId}
        aria-describedby={descriptionId}
        size="sm"
        font={field.font ?? "default"}
        className="w-full max-w-full"
        type={field.control === "password" ? "password" : undefined}
        autoComplete={field.control === "password" ? "off" : undefined}
        value={rejected ?? persisted}
        placeholder={field.placeholder}
        onCommit={(next) => {
          const isEmpty = field.preserveWhitespace ? next.length === 0 : next.trim().length === 0;
          const clears = field.clearWhenEmpty === "omit" && isEmpty;
          if (!clears && field.accepts?.(next) === false) {
            setRejectedState({ persisted, value: next });
            return;
          }
          setRejectedState(null);
          onFieldChange(next);
        }}
        aria-invalid={rejected !== null || undefined}
        spellCheck={false}
      />
      {rejected !== null ? (
        <p className="text-2xs text-destructive">
          <T>Enter a valid value. It was not saved.</T>
        </p>
      ) : null}
    </div>
  );
}

function FieldFrame(props: {
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly children: ReactNode;
}) {
  if (props.variant === "card") {
    return <div>{props.children}</div>;
  }
  return <div className="grid gap-1.5">{props.children}</div>;
}

interface ProviderSettingsFieldRowProps {
  readonly field: ProviderSettingsFieldModel;
  readonly value: unknown;
  readonly idPrefix: string;
  readonly variant: ProviderSettingsFormProps["variant"];
  readonly onEdit: (apply: ProviderConfigUpdater) => void;
  readonly managedReason?: string | undefined;
  readonly environmentId: EnvironmentId | undefined;
}

function ProviderSettingsFieldRow({
  field,
  value,
  idPrefix,
  variant,
  onEdit,
  managedReason,
  environmentId,
}: ProviderSettingsFieldRowProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const inputId = `${idPrefix}-${field.key}`;
  const updateField = (nextValue: ProviderSettingsFieldValue) =>
    onEdit((current) => nextProviderConfigWithFieldValue(current, field, nextValue));
  const descriptionClassName =
    variant === "dialog"
      ? "text-2xs text-muted-foreground"
      : "mt-1 block text-xs text-muted-foreground";
  const label = <span className="text-xs font-medium text-foreground">{t(field.label)}</span>;
  const descriptionContent =
    field.description || field.descriptionLink ? (
      <>
        {field.description ? t(field.description) : null}
        {field.descriptionLink ? (
          <>
            {" "}
            <InlineButton
              render={
                <a href={field.descriptionLink.href} target="_blank" rel="noreferrer noopener" />
              }
            >
              {t(field.descriptionLink.label)}
            </InlineButton>
          </>
        ) : null}
      </>
    ) : null;
  const description = descriptionContent ? (
    <span className={descriptionClassName}>{descriptionContent}</span>
  ) : null;

  if (variant === "settings") {
    const descriptionId = descriptionContent ? `${inputId}-description` : undefined;
    const secretConfigured =
      field.secret === true && readProviderConfigString(value, field.key).length > 0;
    const isStackedText =
      field.layout === "stacked" &&
      field.control !== "switch" &&
      field.control !== "select" &&
      field.control !== "textarea" &&
      !field.secret &&
      !(field.acceptsSecretReference && environmentId !== undefined);
    if (isStackedText) {
      return (
        <SettingsRow
          title={<label htmlFor={inputId}>{t(field.label)}</label>}
          description={
            field.description ? <span id={descriptionId}>{t(field.description)}</span> : undefined
          }
          managed={managedReason}
        >
          <div className="mt-3 pb-1">
            <div
              inert={managedReason !== undefined}
              aria-disabled={managedReason !== undefined || undefined}
              className={cn(managedReason !== undefined && "opacity-50 select-none")}
            >
              <ProviderSettingsTextInput
                field={field}
                value={value}
                inputId={inputId}
                descriptionId={descriptionId}
                onFieldChange={updateField}
              />
            </div>
            {managedReason !== undefined ? (
              <p className="mt-1 text-2xs text-muted-foreground">{managedReason}</p>
            ) : null}
          </div>
        </SettingsRow>
      );
    }
    const control =
      field.control === "switch" ? (
        <Switch
          checked={readProviderConfigBoolean(value, field.key, field.defaultBooleanValue)}
          onCheckedChange={(checked) => updateField(Boolean(checked))}
          aria-label={t(field.label)}
          aria-describedby={descriptionId}
        />
      ) : field.control === "select" ? (
        <ProviderSettingsSelect
          field={field}
          value={value}
          inputId={inputId}
          size="sm"
          className="w-full max-w-full @min-[32rem]/settings-row:w-72"
          onFieldChange={updateField}
        />
      ) : field.control === "textarea" ? (
        <Textarea
          id={inputId}
          aria-describedby={descriptionId}
          className="w-full max-w-full @min-[32rem]/settings-row:w-[min(24rem,50cqw)]"
          value={readProviderConfigString(value, field.key)}
          onChange={(event) => updateField(event.target.value)}
          placeholder={field.placeholder ? t(field.placeholder) : undefined}
          spellCheck={false}
        />
      ) : field.acceptsSecretReference && environmentId !== undefined ? (
        <SecretSettingsControl
          field={field}
          value={value}
          inputId={inputId}
          descriptionId={descriptionId}
          environmentId={environmentId}
          onFieldChange={updateField}
        />
      ) : field.secret ? (
        <div className="flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-72">
          <SecretInput
            id={inputId}
            aria-describedby={descriptionId}
            size="sm"
            className="min-w-0 flex-1"
            configured={secretConfigured}
            value=""
            onCommit={(next) => updateField(next)}
          />
          {secretConfigured ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost-destructive"
              onClick={() => updateField("")}
              aria-label={gt`Clear ${{ field: field.label }}`}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ) : (
        <ProviderSettingsTextInput
          field={field}
          value={value}
          inputId={inputId}
          descriptionId={descriptionId}
          onFieldChange={updateField}
        />
      );

    return (
      <SettingsRow
        title={
          field.control === "switch" ? (
            t(field.label)
          ) : (
            <label htmlFor={inputId}>{t(field.label)}</label>
          )
        }
        description={
          descriptionContent ? <span id={descriptionId}>{descriptionContent}</span> : undefined
        }
        control={control}
        managed={managedReason}
      />
    );
  }

  if (field.control === "switch") {
    return (
      <FieldFrame variant={variant}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            {label}
            {description}
          </div>
          <Switch
            checked={readProviderConfigBoolean(value, field.key, field.defaultBooleanValue)}
            onCheckedChange={(checked) => updateField(Boolean(checked))}
            aria-label={t(field.label)}
          />
        </div>
      </FieldFrame>
    );
  }

  if (field.control === "select") {
    return (
      <FieldFrame variant={variant}>
        <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
          {label}
          <ProviderSettingsSelect
            field={field}
            value={value}
            inputId={inputId}
            size="sm"
            className={cn("w-full", variant === "card" && "mt-1.5")}
            onFieldChange={updateField}
          />
          {description}
        </label>
      </FieldFrame>
    );
  }

  if (field.control === "textarea") {
    return (
      <FieldFrame variant={variant}>
        <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
          {label}
          <Textarea
            id={inputId}
            className={cn(variant === "card" && "mt-1.5")}
            value={readProviderConfigString(value, field.key)}
            onChange={(event) => updateField(event.target.value)}
            placeholder={field.placeholder ? t(field.placeholder) : undefined}
            spellCheck={false}
          />
          {description}
        </label>
      </FieldFrame>
    );
  }

  const type = field.control === "password" ? "password" : undefined;
  const BufferedInput = field.secret ? SecretInput : DraftInput;
  const ControlledInput = field.secret ? SecretInput : Input;
  return (
    <FieldFrame variant={variant}>
      <label htmlFor={inputId} className={cn(variant === "card" && "block")}>
        {label}
        {variant === "card" ? (
          <BufferedInput
            id={inputId}
            size="sm"
            className="mt-1.5"
            type={field.secret ? undefined : type}
            autoComplete={!field.secret && field.control === "password" ? "off" : undefined}
            value={readProviderConfigString(value, field.key)}
            onCommit={(next) => updateField(next)}
            placeholder={field.placeholder ? t(field.placeholder) : undefined}
            spellCheck={false}
          />
        ) : (
          <ControlledInput
            id={inputId}
            type={field.secret ? undefined : type}
            autoComplete={!field.secret && field.control === "password" ? "off" : undefined}
            value={readProviderConfigString(value, field.key)}
            onChange={(event) => updateField(event.target.value)}
            placeholder={field.placeholder ? t(field.placeholder) : undefined}
            spellCheck={false}
          />
        )}
        {description}
      </label>
    </FieldFrame>
  );
}

export function ProviderSettingsForm({
  definition,
  value,
  idPrefix,
  variant,
  onChange,
  managed,
  environmentId,
}: ProviderSettingsFormProps) {
  const resolve = useMessages();
  // Layer in-flight async commits so back-to-back sibling edits (e.g. regex then replacement) do not
  // overwrite each other until the config stream echoes each one.
  const [pendingState, setPendingState] = useState<PendingConfigState>(() => ({
    scope: idPrefix,
    storedKey: canonicalProviderConfigKey(value),
    edits: [],
  }));
  const storedKey = canonicalProviderConfigKey(value);
  const activePendingState = reconcilePendingConfigState(pendingState, idPrefix, storedKey);
  if (activePendingState !== pendingState) {
    setPendingState(activePendingState);
  }
  const pendingStateRef = useRef(activePendingState);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the reconciled queue so commitEdit reads the same edits the render derived
  useLayoutEffect(() => {
    pendingStateRef.current = activePendingState;
  }, [activePendingState]);
  const effectiveValue = applyPendingConfigEdits(value, activePendingState.edits);

  const commitEdit = (apply: ProviderConfigUpdater) => {
    const current = reconcilePendingConfigState(pendingStateRef.current, idPrefix, storedKey);
    const currentEffective = applyPendingConfigEdits(value, current.edits);
    const nextConfig = apply(currentEffective);
    // Nothing changed, e.g. whitespace typed into an empty `omit` field; do not echo or queue it.
    if (canonicalProviderConfigKey(nextConfig) === canonicalProviderConfigKey(currentEffective)) {
      return;
    }
    const result = onChange(nextConfig);
    if (
      result === null ||
      result === undefined ||
      typeof (result as PromiseLike<unknown>).then !== "function"
    ) {
      return;
    }
    const id = nextPendingConfigEditId();
    const nextState: PendingConfigState = {
      scope: idPrefix,
      storedKey,
      edits: [
        ...current.edits,
        {
          id,
          scope: idPrefix,
          expectedKey: canonicalProviderConfigKey(nextConfig),
          settled: false,
          apply,
        },
      ],
    };
    pendingStateRef.current = nextState;
    setPendingState(nextState);
    // Settle on the latest queue so an echo that already pruned this edit cannot be revived.
    const settle = (saved: boolean) => {
      const latest = pendingStateRef.current;
      const edits = settlePendingConfigEdit(latest.edits, id, saved);
      if (edits === latest.edits) return;
      const settledState: PendingConfigState = { ...latest, edits };
      pendingStateRef.current = settledState;
      setPendingState(settledState);
    };
    void Promise.resolve(result).then(
      (outcome) => settle(outcome !== false),
      () => settle(false),
    );
  };

  const fields = deriveProviderSettingsFields(definition, effectiveValue ?? {}, resolve).filter(
    (field) =>
      definition.driverKind !== "codex" ||
      codexConnectionMode(effectiveValue) !== "byok" ||
      !["homePath", "shadowHomePath", "launchArgs"].includes(field.key),
  );
  const isLocalAcp =
    definition.driverKind === "acpRegistry" &&
    readProviderConfigString(effectiveValue, "source") === "local";

  if (fields.length === 0) {
    return null;
  }

  return (
    <>
      {fields.map((field) => (
        <ProviderSettingsFieldRow
          key={field.key}
          field={field}
          value={effectiveValue}
          idPrefix={idPrefix}
          variant={variant}
          onEdit={commitEdit}
          managedReason={managed?.keys.has(field.key) ? managed.reason : undefined}
          environmentId={environmentId}
        />
      ))}
      {isLocalAcp ? (
        <ProviderCommandArguments
          value={effectiveValue}
          onEdit={commitEdit}
          managedReason={managed?.keys.has("commandArgs") ? managed.reason : undefined}
        />
      ) : null}
    </>
  );
}
