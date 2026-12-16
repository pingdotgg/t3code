import { normalizePublicUrl } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerSettings from "../serverSettings.ts";

/**
 * The origin other machines reach this host at, from the `publicAccess.url` server setting.
 * Every Linear agent read goes through here, so the public-access work can swap this one call
 * for its `PublicAccess.effectiveUrl`.
 */
export const resolvePublicBaseUrl = Effect.fn("LinearAgent.resolvePublicBaseUrl")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.option);
  if (Option.isNone(current)) return Option.none<string>();
  const url = current.value.publicAccess.url;
  if (url === undefined) return Option.none<string>();
  const checked = normalizePublicUrl(url);
  return checked.ok ? Option.some(checked.url) : Option.none<string>();
});
