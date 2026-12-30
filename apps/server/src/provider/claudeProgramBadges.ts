import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { type ClaudeModelCatalog, resolveClaudeReportedModelSlug } from "./ClaudeModelCatalog.ts";
import { readAccessToken, withClaudeHeaders } from "./claudeResetCredits.ts";

const BOOTSTRAP_URL = "https://api.anthropic.com/api/claude_cli/bootstrap";

const BootstrapResponse = Schema.Struct({
  program_badge_models: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
const BadgedModel = Schema.Struct({
  id: Schema.String,
  program_badge: Schema.Struct({ message: Schema.String }),
});
const decodeBadgedModel = Schema.decodeUnknownOption(BadgedModel);

/** Badge text by the model ID Anthropic reports. */
export type ClaudeProgramBadges = ReadonlyMap<string, string>;

/**
 * Reads the Cyber Verification Program access that Anthropic reports for the signed-in account.
 * The Agent SDK leaves it out. Any failure shows no badge, because a guess could claim access the
 * account does not have.
 */
export const readClaudeProgramBadges = Effect.fn("readClaudeProgramBadges")(
  function* (configDir: string, version: string) {
    const token = yield* readAccessToken(configDir);
    if (!token) return undefined;
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      // Anthropic leaves the badges out unless both parameters have exactly these values.
      HttpClientRequest.get(BOOTSTRAP_URL, {
        urlParams: { entrypoint: "cli", program_badges: "1" },
      }).pipe(withClaudeHeaders(token, version)),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(BootstrapResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    const badges = new Map<string, string>();
    for (const raw of body.program_badge_models ?? []) {
      const model = Option.getOrUndefined(decodeBadgedModel(raw));
      const message = model?.program_badge.message.trim();
      if (model && message) badges.set(model.id, message);
    }
    return badges;
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export function applyClaudeProgramBadges(
  catalog: ClaudeModelCatalog,
  models: ReadonlyArray<ServerProviderModel>,
  badges: ClaudeProgramBadges | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!badges?.size) return models;
  const badgeBySlug = new Map(
    Array.from(badges, ([id, badge]) => [resolveClaudeReportedModelSlug(catalog, id), badge]),
  );
  return models.map((model) => {
    const programBadge = model.isCustom ? undefined : badgeBySlug.get(model.slug);
    return programBadge ? { ...model, programBadge } : model;
  });
}
