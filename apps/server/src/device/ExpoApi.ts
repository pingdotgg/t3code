/**
 * Expo's GraphQL API for Expo Simulators sessions. The operations in
 * `ExpoApi.graphql` are the ones eas-cli's `simulator:*` commands send; their
 * client is generated from `schema/expo.graphql` (`vp run generate`).
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type { DeviceRunSessionStatus } from "../../schema/expo.graphql.ts";

export type ExpoCredentialSource = "settings" | "env" | "eas-login";

export interface ExpoCredential {
  readonly source: ExpoCredentialSource;
  readonly header: {
    readonly name: "authorization" | "expo-session";
    readonly value: Redacted.Redacted<string>;
  };
}

export class ExpoNotSignedInError extends Schema.TaggedError<ExpoNotSignedInError>()(
  "ExpoNotSignedInError",
  {},
) {
  override get message(): string {
    return "No Expo credential on the server: save an access token for this host, set EXPO_TOKEN, or run `eas login`.";
  }
}

const CREDENTIAL_SOURCE_NAMES: Record<ExpoCredentialSource, string> = {
  settings: "The access token saved for this host",
  env: "EXPO_TOKEN",
  "eas-login": "The eas login session",
};

export class ExpoInvalidCredentialError extends Schema.TaggedError<ExpoInvalidCredentialError>()(
  "ExpoInvalidCredentialError",
  { source: Schema.Literals(["settings", "env", "eas-login"]) },
) {
  override get message(): string {
    return `${CREDENTIAL_SOURCE_NAMES[this.source]} is not a usable Expo credential. Replace it.`;
  }
}

/**
 * Expo credentials are printable ASCII. Anything else (the redacted
 * placeholder, a pasted newline) would fail inside fetch with the header
 * value in its message, so it is refused here.
 */
const credential = (
  source: ExpoCredentialSource,
  header: ExpoCredential["header"]["name"],
  value: string,
) =>
  /^[\x21-\x7e]+$/.test(value)
    ? Effect.succeed({
        source,
        header: {
          name: header,
          value: Redacted.make(header === "authorization" ? `Bearer ${value}` : value),
        },
      } satisfies ExpoCredential)
    : Effect.fail(new ExpoInvalidCredentialError({ source }));

export class ExpoApiError extends Schema.TaggedError<ExpoApiError>()("ExpoApiError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  /**
   * Expo answered and refused, so a mutation did nothing. Otherwise (no
   * answer, a server error, an answer that did not decode) it may have run.
   */
  rejected: Schema.optional(Schema.Boolean),
  /** The HTTP status Expo answered with, when it answered. */
  status: Schema.optional(Schema.Int),
}) {
  override get message(): string {
    return `Expo could not ${this.operation}${this.detail ? `: ${this.detail}` : "."}`;
  }
}

/** `eas login` and `expo login` keep the session secret here. */
const ExpoState = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ sessionSecret: Schema.optional(Schema.NullOr(Schema.String)) }),
      ),
    ),
  }),
);
const decodeExpoState = Schema.decodeUnknownOption(ExpoState);

/** A token saved for the host, then EXPO_TOKEN, then the `eas login` session. */
export const resolveExpoCredential = Effect.fn("ExpoApi.resolveExpoCredential")(function* (
  savedToken: string,
) {
  const saved = savedToken.trim();
  if (saved !== "") return yield* credential("settings", "authorization", saved);
  const fromEnv = (yield* HostProcess.Environment).EXPO_TOKEN?.trim();
  if (fromEnv) return yield* credential("env", "authorization", fromEnv);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = path.join(yield* HostProcess.HomeDirectory, ".expo", "state.json");
  const state = yield* fs.readFileString(statePath).pipe(Effect.option);
  const secret = Option.flatMap(state, decodeExpoState).pipe(
    Option.flatMap((value) => Option.fromNullishOr(value.auth?.sessionSecret?.trim() || null)),
  );
  if (Option.isNone(secret)) return yield* new ExpoNotSignedInError();
  return yield* credential("eas-login", "expo-session", secret.value);
});

export type EasSessionStatus = DeviceRunSessionStatus;

export interface EasSession {
  readonly id: string;
  readonly status: EasSessionStatus;
  /** Present once the simulator is ready; tokens grant full device control. */
  readonly endpoints: {
    readonly agentDevice: { readonly url: string; readonly token: Redacted.Redacted<string> };
    readonly preview: { readonly url: string; readonly token: Redacted.Redacted<string> } | null;
  } | null;
}

export interface EasApp {
  readonly id: string;
  readonly fullName: string;
}

export interface CreateEasSessionInput {
  readonly appId: string;
  readonly platform: "ios" | "android";
  readonly name: string;
  readonly maxRunTimeMinutes: number;
  readonly maxIdleTimeMinutes: number;
}

export type ExpoApi = ReturnType<typeof import("./ExpoApiRuntime.ts").makeExpoApi>;

export const makeExpoApi = (http: HttpClient.HttpClient, credential: ExpoCredential): ExpoApi => {
  let implementation: ExpoApi | undefined;
  const api = Effect.promise(() => import("./ExpoApiRuntime.ts")).pipe(
    Effect.map((module) => (implementation ??= module.makeExpoApi(http, credential))),
  );
  return {
    credential,
    viewer: api.pipe(Effect.flatMap((expo) => expo.viewer)),
    // Untraced: the loaded implementation traces each Expo operation.
    create: Effect.fnUntraced(function* (input) {
      return yield* (yield* api).create(input);
    }),
    session: Effect.fnUntraced(function* (id) {
      return yield* (yield* api).session(id);
    }),
    activeSessions: Effect.fnUntraced(function* (appId) {
      return yield* (yield* api).activeSessions(appId);
    }),
    stop: Effect.fnUntraced(function* (id) {
      return yield* (yield* api).stop(id);
    }),
  };
};
