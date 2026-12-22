import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MeituanOidcAuthState = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "signing_in",
]);
export type MeituanOidcAuthState = typeof MeituanOidcAuthState.Type;

export const MeituanOidcStatus = Schema.Struct({
  status: MeituanOidcAuthState,
  modifiedAt: Schema.NullOr(Schema.Number),
  mis: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  error: Schema.NullOr(Schema.String),
});
export type MeituanOidcStatus = typeof MeituanOidcStatus.Type;

export const MeituanOidcMutation = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start") }),
  Schema.Struct({
    action: Schema.Literal("cancel"),
    threadId: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({ action: Schema.Literal("refresh") }),
]);
export type MeituanOidcMutation = typeof MeituanOidcMutation.Type;

export const MeituanOidcMutationResult = Schema.NullOr(
  Schema.Struct({
    threadId: TrimmedNonEmptyString,
    tabId: TrimmedNonEmptyString,
  }),
);
export type MeituanOidcMutationResult = typeof MeituanOidcMutationResult.Type;

export class MeituanOidcRpcError extends Schema.TaggedError<
  MeituanOidcRpcError,
  { readonly brand: unique symbol }
>()("MeituanOidcRpcError", {
  detail: TrimmedNonEmptyString,
}) {
  override get message(): string {
    return this.detail;
  }
}
