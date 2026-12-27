import { BwsKeyName } from "@t3tools/contracts/bws";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import {
  definition,
  normalizeBwsSecretReference,
  type BwsSecretProviderConfig,
} from "../shared/definition.ts";

export const BwsAccessToken = Context.Reference<Redacted.Redacted<string> | undefined>(
  "@t3tools/secret-provider-bws/BwsAccessToken",
  { defaultValue: () => undefined },
);

export class BwsCliError extends Schema.TaggedError<BwsCliError>()("BwsCliError", {
  cause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.Literals(["unavailable", "invalid_output", "ambiguous_key", "invalid_key"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "Bitwarden Secrets Manager is unavailable. Check the bws CLI and the server's machine account.";
      case "invalid_output":
        return "The bws CLI returned unexpected output.";
      case "ambiguous_key":
        return "More than one Bitwarden secret has this key. Select a project or use a unique key name.";
      case "invalid_key":
        return definition.invalidReferenceMessage;
    }
  }
}

const metadata = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  note: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  revisionDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeMetadata = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(metadata)));
const decodeValues = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String }))),
);
const isKeyName = Schema.is(BwsKeyName);

const readList = Effect.fn("BwsDriver.readList")(function* (config: BwsSecretProviderConfig) {
  const binary = config.binaryPath ?? "bws";
  const args = [
    "secret",
    "list",
    ...(config.projectId ? [config.projectId] : []),
    "--output",
    "json",
  ];
  const token = yield* BwsAccessToken;
  const response = yield* spawnAndCollect(
    binary,
    ChildProcess.make(binary, args, {
      shell: false,
      extendEnv: true,
      ...(token === undefined ? {} : { env: { BWS_ACCESS_TOKEN: token } }),
    }),
  ).pipe(
    Effect.mapError((cause) => new BwsCliError({ reason: "unavailable", cause: cause._tag })),
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.fail(new BwsCliError({ reason: "unavailable" })),
    }),
  );
  if (response.code !== 0) return yield* new BwsCliError({ reason: "unavailable" });
  return response.stdout;
});

export const listBwsSecretMetadata = Effect.fn("BwsDriver.listSecretMetadata")(function* (
  config: BwsSecretProviderConfig = {},
  query = "",
) {
  // The decoder projects the CLI output into a shape that has no value field, including on errors.
  const result = decodeMetadata(yield* readList(config));
  if (Option.isNone(result)) return yield* new BwsCliError({ reason: "invalid_output" });
  const needle = query.trim().toLowerCase();
  return result.value.flatMap(({ id, key, note, projectId, revisionDate }) => {
    const text = note ?? "";
    return isKeyName(key) &&
      (key.toLowerCase().includes(needle) || text.toLowerCase().includes(needle))
      ? [
          {
            id,
            key,
            note: text,
            ...(typeof projectId === "string" ? { projectId } : {}),
            ...(typeof revisionDate === "string" ? { revisionDate } : {}),
          },
        ]
      : [];
  });
});

export const verifyBwsSecretKey = Effect.fn("BwsDriver.verifySecretKey")(function* (
  keyName: string,
  config: BwsSecretProviderConfig = {},
) {
  const reference = normalizeBwsSecretReference(keyName);
  if (reference === undefined) return yield* new BwsCliError({ reason: "invalid_key" });
  const key = reference.slice("bws://".length);
  const matches = (yield* listBwsSecretMetadata(config, key)).filter((item) => item.key === key);
  if (matches.length > 1) return yield* new BwsCliError({ reason: "ambiguous_key" });
  const match = matches[0];
  return match === undefined
    ? { exists: false, key, reference }
    : { exists: true, key, reference, note: match.note };
});

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  cache: false,
  read: Effect.fn("BwsDriver.read")(function* (config, references) {
    const requested = references.map((reference) =>
      definition.isReference(reference) ? reference.slice("bws://".length) : undefined,
    );
    if (requested.every((key) => key === undefined)) return requested;
    const output = yield* readList(config).pipe(Effect.option);
    if (Option.isNone(output)) return requested.map(() => undefined);
    const values = decodeValues(output.value);
    if (Option.isNone(values)) return requested.map(() => undefined);
    const byKey = new Map<string, string | undefined>();
    const wanted = new Set(requested);
    for (const { key, value } of values.value) {
      if (wanted.has(key)) byKey.set(key, byKey.has(key) ? undefined : value);
    }
    return requested.map((key) => (key === undefined ? undefined : byKey.get(key)));
  }),
});
