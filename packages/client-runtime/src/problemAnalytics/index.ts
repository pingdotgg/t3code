import { createAnalytics, type Analytics, type AnalyticsOptions } from "@gils/analytics";
export type { KeyValue, QueuePersistence } from "@gils/analytics";
import type { PropsOf } from "@gils/analytics/plan";

import plan from "./plan.ts";
import { setRpcFailureListener } from "./rpcFailure.ts";
import { sendProblemAnalytics } from "./sender.ts";
import { connectionTransport } from "./transport.ts";

export { createRageClickDetector, type RageClickTarget } from "./rageClicks.ts";
export { layerSender } from "./sender.ts";
export type { ProblemAnalyticsSend } from "./transport.ts";

type ProblemEvents = (typeof plan)["events"];
export type ProblemAnalytics = Analytics<ProblemEvents>;
export type ProblemEventName = keyof ProblemEvents & string;

let instance: ProblemAnalytics | null = null;

/** The running client, once a surface started it. */
export const problemAnalytics = () => instance;

/**
 * Starts the Gils Analytics client for this surface (once): events go out over the T3 connection,
 * and only after the person agreed in Settings.
 */
export function startProblemAnalytics(
  options: Omit<AnalyticsOptions<ProblemEvents>, "app" | "appName" | "plan" | "transport">,
): ProblemAnalytics {
  if (instance !== null) return instance;
  const started = createAnalytics({
    ...options,
    app: "t3code",
    appName: "T3 Code",
    plan,
    transport: connectionTransport(sendProblemAnalytics),
  });
  instance = started;
  setRpcFailureListener((method, reason) => started.track("rpc_failed", { method, reason }));
  return started;
}

/** Reports a problem; does nothing before the client started (tests, guest pages). */
export function trackProblem<const K extends ProblemEventName>(
  name: K,
  props: PropsOf<ProblemEvents[K]>,
) {
  (instance as Analytics<ProblemEvents> | null)?.track(name, props as never);
}
