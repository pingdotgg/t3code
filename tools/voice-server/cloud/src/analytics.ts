import { analyticsProxy, type AnalyticsBinding } from "@gils/analytics/worker";
import problemAnalyticsPlan from "../../../../packages/client-runtime/src/problemAnalytics/plan.ts";

export const ANALYTICS_BASE = "/v1/analytics";

/**
 * T3 Code's problem analytics (gils-studio/t3code#239): a host hands on its clients' batches,
 * beacons and deletions; the proxy checks them against the plan and passes them to Gils
 * Analytics. Null when the path is not one of the proxy's routes.
 */
export const forwardAnalytics = (
  request: Request,
  ingest: AnalyticsBinding | undefined,
): Promise<Response | null> =>
  analyticsProxy(ingest, {
    app: "t3code",
    env: "production",
    plan: problemAnalyticsPlan,
    base: ANALYTICS_BASE,
  })(request);
