import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

const Endpoint = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      );
    } catch {
      return false;
    }
  }),
);

const Forge = Schema.Struct({
  protocol: Schema.Literal("t3-read-v1"),
  endpoint: Endpoint,
  displayName: Label,
  remoteHost: Schema.String.check(
    Schema.isMaxLength(253),
    Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u),
  ),
});

const Tracker = Schema.Struct({
  protocol: Schema.Literal("t3-read-v1"),
  endpoint: Endpoint,
  displayName: Label,
  scopeNoun: Label,
  credentialLabel: Label,
});

export const pluginSourceControlFields = {
  sourceControl: Schema.optionalKey(Forge),
  issueTracker: Schema.optionalKey(Tracker),
};

export type PluginForge = typeof Forge.Type;
export type PluginIssueTracker = typeof Tracker.Type;
