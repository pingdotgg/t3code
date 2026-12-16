import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";

import { wrapUntrustedWebhookText } from "../scheduledTasks/webhookTemplate.ts";

/**
 * Frames text a person or a tracker wrote as untrusted data before it reaches an agent prompt:
 * each section sits in a tag with a random id, and an @mention is neutralised.
 * `source` names the tracker the text was copied from.
 */
export const frameUntrusted = (sections: ReadonlyArray<string>, source: string) =>
  Effect.map(randomUuidV4, (uuid) =>
    wrapUntrustedWebhookText(sections, uuid.replaceAll("-", "").slice(0, 12), source),
  );
