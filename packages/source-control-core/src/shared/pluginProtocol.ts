import {
  ChangeRequestState,
  GitRefName,
  PositiveInt,
  SourceControlProviderKind,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const Manifest = Schema.fromJsonString(
  Schema.Struct({
    apiVersion: Schema.Literal(1),
    id: SourceControlProviderKind,
    label: TrimmedNonEmptyString.check(Schema.isMaxLength(96)),
    hosts: Schema.NonEmptyArray(
      Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/)),
    ),
  }),
);

const Review = Schema.Struct({
  number: PositiveInt,
  title: TrimmedNonEmptyString,
  baseBranch: GitRefName,
  url: Schema.String.check(
    Schema.makeFilter((value) => {
      const url = URL.parse(value);
      return (
        url !== null && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      );
    }),
  ),
  state: ChangeRequestState,
});

export const decodeReview = Schema.decodeEffect(Schema.fromJsonString(Schema.NullOr(Review)));
export const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      apiVersion: Schema.Literal(1),
      operation: Schema.Literal("lookupReview"),
      branch: Schema.String,
      host: Schema.String,
      repository: Schema.String,
      commit: Schema.String,
    }),
  ),
);
