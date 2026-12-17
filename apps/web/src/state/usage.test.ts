import {
  EnvironmentId,
  UsageDay,
  type ServerConfig,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import { expect, it } from "vite-plus/test";

import { showsUsageErrorsOnly, usageWindowAvailability } from "./usage";

it("sends bounded days only once the live config advertises them", () => {
  const preset: UsageSummaryInput = {
    sinceDay: UsageDay.make("2026-09-01"),
    untilDay: UsageDay.make("2026-09-04"),
    timeZone: "UTC",
  };
  const bounded: UsageSummaryInput = {
    ...preset,
    resolution: "boundedDay",
    sinceTime: "2026-09-01T13:00:00Z",
    untilTime: "2026-09-04T06:00:00Z",
  };
  const config = (usageBoundedDay?: boolean) => () =>
    (usageBoundedDay === undefined ? {} : { usageBoundedDay }) as ServerConfig;
  expect(usageWindowAvailability(preset, "offline", config())).toBe("ready");
  expect(usageWindowAvailability(bounded, "connected", () => null)).toBe("pending");
  expect(usageWindowAvailability(bounded, "connected", config())).toBe("unsupported");
  expect(usageWindowAvailability(bounded, "connected", config(true))).toBe("ready");
  expect(usageWindowAvailability(bounded, "reconnecting", config(true))).toBe("pending");
  expect(usageWindowAvailability(bounded, "offline", config(true))).toBe("disconnected");
});

it("shows errors instead of a false zero unless an environment answered or is loading without errors", () => {
  const status = (patch: Partial<EnvironmentUsageStatus>): EnvironmentUsageStatus => ({
    environmentId: EnvironmentId.make("env"),
    label: "env",
    pinned: false,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    isConnected: true,
    error: null,
    summary: null,
    ...patch,
  });
  const outdated = status({ requiresUsageWindowUpdate: true, error: "Update this environment." });
  expect(showsUsageErrorsOnly([outdated])).toBe(true);
  expect(showsUsageErrorsOnly([outdated, status({ isPending: true })])).toBe(false);
  expect(
    showsUsageErrorsOnly([status({ error: "Could not report usage.", isPending: true })]),
  ).toBe(true);
  expect(showsUsageErrorsOnly([status({ isPending: true })])).toBe(false);
  expect(
    showsUsageErrorsOnly([outdated, status({ summary: {} as EnvironmentUsageStatus["summary"] })]),
  ).toBe(false);
});
