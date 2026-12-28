import { AGENT_ACTIVITY_PUBLISH_RATE_LIMIT } from "../agentActivity/publishRateLimit.ts";

const PERIOD_MS = AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds * 1_000;

/**
 * Limits what each host can publish over its socket, like the relay does for requests, so one busy
 * host can't hold up the account's presence and permission changes. Kept in memory: an object that
 * slept was not busy.
 */
export const makePublishBudget = () => {
  const windows = new Map<string, { readonly startedAt: number; used: number }>();
  return {
    allow: (environmentId: string, now: number) => {
      const current = windows.get(environmentId);
      if (current === undefined || now - current.startedAt >= PERIOD_MS) {
        windows.set(environmentId, { startedAt: now, used: 1 });
        return true;
      }
      current.used += 1;
      return current.used <= AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.limit;
    },
  };
};
export type PublishBudget = ReturnType<typeof makePublishBudget>;
