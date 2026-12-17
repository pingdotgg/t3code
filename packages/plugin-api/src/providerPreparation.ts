import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  type ProviderInstanceId,
  type ProviderPreparationPresets,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { LocalId } from "./identifier.ts";

const Field = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]*$/),
  Schema.isMaxLength(128),
);

export const ProviderPreparationDeclaration = Schema.Struct({
  localId: LocalId,
  version: Schema.Literal("1"),
  driverKinds: Schema.NonEmptyArray(ProviderDriverKind).check(Schema.isMaxLength(32)),
  /** Run only for instances that select this plugin via T3CODE_PROVIDER_PREPARATION. */
  optIn: Schema.Literal(true),
  /** Require a server-published preset, stored with the plugin as a single selection. */
  presets: Schema.optionalKey(Schema.Literal(true)),
  order: Schema.Int.check(Schema.isBetween({ minimum: -10_000, maximum: 10_000 })),
  configFields: Schema.Array(Field).check(Schema.isMaxLength(32)),
  environmentNames: Schema.Array(ProviderInstanceEnvironmentVariableName).check(
    Schema.isMaxLength(64),
  ),
});
export type ProviderPreparationDeclaration = typeof ProviderPreparationDeclaration.Type;

export const ProviderPreparationPatch = Schema.Struct({
  /** Values use the driver's decoded setting types; the host validates them before launch. */
  config: Schema.Record(Field, Schema.Json),
  environment: Schema.Array(
    Schema.Struct({
      name: ProviderInstanceEnvironmentVariableName,
      value: Schema.String.check(Schema.isMaxLength(32_768)),
      sensitive: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(64)),
  /** A selected endpoint can narrow the driver catalog. Positions are one-based. */
  catalog: Schema.optionalKey(
    Schema.Struct({
      endpoint: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 })),
      models: Schema.NonEmptyArray(
        Schema.NonEmptyString.check(
          Schema.isTrimmed(),
          Schema.isMaxLength(256),
          Schema.isPattern(/^[^\p{Cc}]+$/u),
        ),
      ),
    }),
  ),
  /** Change when external resources alter which native conversations remain compatible. */
  continuationKey: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536,
    { message: "Provider preparation exceeds its encoded byte limit." },
  ),
);
export type ProviderPreparationPatch = typeof ProviderPreparationPatch.Type;

export interface ProviderPreparationRequest {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly presetId?: string;
  /** Only declared, non-secret settings are visible. Saved settings are never changed. */
  readonly config: Readonly<Record<string, Schema.Json>>;
  /** Only declared, non-sensitive instance variables are visible; ambient values are excluded. */
  readonly environment: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface ProviderPreparationImplementation<R = never> {
  readonly declaration: ProviderPreparationDeclaration;
  /** Called once at server startup. Only publish identifiers and labels safe for all clients. */
  readonly listPresets?: (input: {
    readonly stateDir: string;
  }) => Effect.Effect<ProviderPreparationPresets, string, FileSystem.FileSystem | Path.Path>;
  /** Acquired resources live in the provider instance's scope and close on retirement or failure. */
  readonly prepare: (
    request: ProviderPreparationRequest,
  ) => Effect.Effect<ProviderPreparationPatch, string, R | Scope.Scope>;
}
