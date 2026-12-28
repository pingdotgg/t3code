export const AGENT_ACTIVITY_PUBLISH_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

/** Hosts hold every thread for this long, then publish each one's latest state once. */
export const OBJECT_RETRY_SECONDS = 10;
