import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedJson } from "../../lib/storage.ts";

/**
 * apps/web's dismissed model fallback window on a machine (`${instanceId}:${resetsAt}`): the
 * notice stays hidden until a fallback starts for another window.
 */
export const fallbackNoticeDismissal = (environmentId: string) =>
  storedJson(`t3code:fallback-notice-dismissed:${environmentId}`, Schema.NullOr(Schema.String));

/**
 * apps/web's resume compaction opt-out on a machine's provider instance, saved once Claude's
 * resume compaction question was answered "never" in any of its threads.
 */
export const resumeCompactionDismissal = (environmentId: string, providerInstanceId: string) =>
  storedJson(
    `t3code:resume-compaction-dismissed:${environmentId}:${providerInstanceId}`,
    Schema.Boolean,
  );

export const isResumeCompactionDismissed = (environmentId: string, providerInstanceId: string) =>
  Option.getOrElse(
    resumeCompactionDismissal(environmentId, providerInstanceId).read(),
    () => false,
  );
