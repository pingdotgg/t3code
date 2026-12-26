import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

/** client-runtime's RetainedSkillMentions: skill names kept from this client's folder scans. */
export const RetainedSkillMentions = Schema.Array(
  Schema.Struct({
    instanceId: ProviderInstanceId,
    checkedAt: Schema.String,
    skills: Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString })),
  }),
);
export type RetainedSkillMentions = typeof RetainedSkillMentions.Type;

/**
 * apps/web's skillMentionsAtom: a sent message keeps its skill chips after a reload, before its
 * folder's scan answers, from the names the last launch kept.
 */
export class LiveSkillMentions extends Query.StreamService<LiveSkillMentions>()(
  "server/LiveSkillMentions",
  { args: { environmentId: EnvironmentId }, success: RetainedSkillMentions },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
      return ({ environmentId }) =>
        Option.isNone(servers) ? Stream.succeed([]) : servers.value.skillMentions(environmentId);
    }),
  );
}
