import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { TrimmedString } from "./baseSchemas.ts";
import { DEFAULT_SECRET_READ_HINT, SecretReference } from "./secretReference.ts";

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      /** Store this credential separately and expose only whether it is configured to clients. */
      readonly settingsSecret?: boolean | undefined;
      /** Set by `SettingsSecretValue`: the credential may name a secret provider reference. */
      readonly settingsSecretReference?: boolean | undefined;
      /**
       * The settings that need this credential. Under any others its consumer runs without it, so
       * a reference that cannot be read leaves it empty instead of stopping the consumer. Without
       * this annotation every setting needs it.
       */
      readonly settingsSecretRequirement?: ClassifySecret | undefined;
    }
  }
}

type SecretRequirement = "required" | "optional" | "unused";
type ClassifySecret = (settings: Readonly<Record<string, unknown>>) => SecretRequirement;

export function secretSetting<S extends Schema.Top>(schema: S): S["Rebuild"] {
  return schema.annotateKey({ settingsSecret: true });
}

/** A masked form field is a credential too, so none is saved or sent to clients as plain text. */
export function isSecretSetting(schema: Schema.Top): boolean {
  const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
  if (annotations?.settingsSecret === true) return true;
  const form =
    annotations && "providerSettingsForm" in annotations
      ? (annotations as { readonly providerSettingsForm?: { readonly control?: string } })
          .providerSettingsForm
      : undefined;
  return form?.control === "password";
}

export function secretSettingsFields(schema: {
  readonly fields: Readonly<Record<string, Schema.Top>>;
}): ReadonlyArray<string> {
  return Object.entries(schema.fields).flatMap(([field, fieldSchema]) => {
    return isSecretSetting(fieldSchema) ? [field] : [];
  });
}

/**
 * A credential setting: the literal, which is kept in the secret store and redacted for
 * clients, or the secret reference to read it from, which is not itself a secret and is
 * stored and shown as written. Typing a settings field with it is the whole declaration:
 * forms offer a secret provider for it and the server reads the secret for its consumer.
 */
export const SettingsSecretValue = Schema.Union([TrimmedString, SecretReference]).pipe(
  Schema.annotateKey({ settingsSecret: true, settingsSecretReference: true }),
);
export type SettingsSecretValue = typeof SettingsSecretValue.Type;

export const isSecretReference = Schema.is(SecretReference);

/** Whether a reference appears anywhere in `value`, such as a settings patch or an RPC payload. */
export function containsSecretReference(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  if (isSecretReference(value)) return true;
  return Object.values(value).some(containsSecretReference);
}

/** The literal a credential setting holds, or `""` when it names a secret instead. */
export function settingsSecretLiteral(value: SettingsSecretValue | undefined): string {
  return typeof value === "string" ? value : "";
}

export class SettingsSecretUnresolvedError extends Schema.TaggedError<SettingsSecretUnresolvedError>()(
  "SettingsSecretUnresolvedError",
  { provider: Schema.String, readFailureHint: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    return `Could not read the credential from the secret provider "${this.provider}". ${this.readFailureHint ?? DEFAULT_SECRET_READ_HINT}`;
  }
}

/**
 * The literal a credential setting holds once its secret is resolved. A reference still in place
 * could not be read, and fails instead of passing for a missing token, so callers that would fall
 * back to another credential cannot silently switch accounts.
 */
export const requireSettingsSecretLiteral = (
  value: SettingsSecretValue | undefined,
  secretProviders: Readonly<Record<string, { readonly label: string } | undefined>>,
): Effect.Effect<string, SettingsSecretUnresolvedError> =>
  isSecretReference(value)
    ? Effect.fail(
        new SettingsSecretUnresolvedError({
          provider:
            (Object.hasOwn(secretProviders, value.provider)
              ? secretProviders[value.provider]?.label.trim()
              : undefined) || value.provider,
        }),
      )
    : Effect.succeed(value ?? "");

export function acceptsSecretReference(schema: Schema.Top): boolean {
  return Schema.resolveAnnotationsKey(schema)?.settingsSecretReference === true;
}

const declaresSecretReference = (ast: SchemaAST.AST) =>
  ast.context?.annotations?.settingsSecretReference === true;

interface SecretReferenceField {
  readonly field: string;
  readonly keyed: boolean;
  readonly classify: ClassifySecret | undefined;
}

/**
 * Fields of a settings struct typed `SettingsSecretValue`, or a record of it such as one value
 * per host; any other schema has none.
 */
function secretReferenceSettingsFields(schema: Schema.Top): ReadonlyArray<SecretReferenceField> {
  if (!SchemaAST.isObjects(schema.ast)) return [];
  return schema.ast.propertySignatures.flatMap<SecretReferenceField>(({ name, type }) => {
    if (typeof name !== "string") return [];
    const classify = type.context?.annotations?.settingsSecretRequirement;
    if (declaresSecretReference(type)) return [{ field: name, keyed: false, classify }];
    return SchemaAST.isObjects(type) &&
      type.indexSignatures.some((signature) => declaresSecretReference(signature.type))
      ? [{ field: name, keyed: true, classify }]
      : [];
  });
}

/** Where a reference sits: a field, or one key of a record field. */
export interface SettingsSecretSlot {
  readonly field: string;
  readonly key: string | undefined;
}

interface SettingsSecretReference extends SettingsSecretSlot {
  readonly reference: SecretReference;
  readonly requirement: SecretRequirement;
}

// Judged on the decoded settings, so a field left at its default counts as that default. Settings
// that do not decode need every credential.
/** Each declared reference slot of `settings` that holds a reference, in field order. */
export function secretReferencesInSettings(
  schema: Schema.Top,
  settings: unknown,
  decodedSettings?: unknown,
): ReadonlyArray<SettingsSecretReference> {
  if (settings === null || typeof settings !== "object") return [];
  const values = settings as Readonly<Record<string, unknown>>;
  let decoded = decodedSettings;
  const requirementFor = (classify: ClassifySecret | undefined): SecretRequirement => {
    if (!classify) return "required";
    decoded ??= Option.getOrNull(Schema.decodeUnknownOption(schema as never)(settings));
    return decoded !== null && typeof decoded === "object"
      ? classify(decoded as Readonly<Record<string, unknown>>)
      : "required";
  };
  return secretReferenceSettingsFields(schema).flatMap<SettingsSecretReference>(
    ({ field, keyed, classify }) => {
      const value = values[field];
      if (!keyed)
        return isSecretReference(value)
          ? [{ field, key: undefined, reference: value, requirement: requirementFor(classify) }]
          : [];
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value).flatMap(([key, entry]) =>
        isSecretReference(entry)
          ? [{ field, key, reference: entry, requirement: requirementFor(classify) }]
          : [],
      );
    },
  );
}

/** `settings` with each slot set to its value, keeping the other keys of a record field. */
export function withSettingsSecrets<Settings extends Readonly<Record<string, unknown>>>(
  settings: Settings,
  slots: ReadonlyArray<SettingsSecretSlot & { readonly value: string }>,
): Settings {
  const next: Record<string, unknown> = { ...settings };
  for (const { field, key, value } of slots) {
    next[field] = key === undefined ? value : { ...(next[field] as object), [key]: value };
  }
  return next as Settings;
}

export const SecretSourceCheckResult = Schema.Union([
  Schema.TaggedStruct("Resolved", {}),
  Schema.TaggedStruct("Failed", { detail: Schema.String }),
]);
export type SecretSourceCheckResult = typeof SecretSourceCheckResult.Type;
