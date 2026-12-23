// 3 can hold rows whose thread `group` an older decoder dropped; replay never resends it.
export const ORCHESTRATION_CACHE_SCHEMA_VERSION = 4 as const;
// Older caches may contain human turns that bypassed server history budgets.
// 7 can hold deferred-turn folds, which a client that reads only 5 would open as work-only folds.
export const ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION = 7 as const;
