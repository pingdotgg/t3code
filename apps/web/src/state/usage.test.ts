import {
  AuthDiagnosticsReadScope,
  EnvironmentId,
  UsageDay,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { showsUsageErrorsOnly, usageByWindowAtom, type EnvironmentUsageStatus } from "./usage";

const { usageSummary, presentationsAtom, sessionStateAtom, initialConfigValueAtom } = vi.hoisted(
  () => ({
    usageSummary: vi.fn(),
    presentationsAtom: vi.fn(),
    sessionStateAtom: vi.fn(),
    initialConfigValueAtom: vi.fn(),
  }),
);

vi.mock("./presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return presentationsAtom();
    },
  },
}));
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  const modelFilter = Atom.make(undefined);
  return { serverEnvironment: { usageSummary, usageModelFilterAtom: () => modelFilter } };
});
vi.mock("./session", () => ({ environmentSession: { sessionStateAtom, initialConfigValueAtom } }));
vi.mock("../rpc/atomRegistry", () => ({}));

it("shows update-required instead of querying once live config lacks bounded days", () => {
  const modern = EnvironmentId.make("modern");
  const present = (id: EnvironmentId) => ({
    connection: { phase: "connected" },
    entry: { target: { label: id } },
    serverConfig: { usageBoundedDay: true },
  });
  presentationsAtom.mockReturnValue(Atom.make(new Map([[modern, present(modern)]])));
  sessionStateAtom.mockReturnValue(
    Atom.make(AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] })),
  );
  const liveConfig = Atom.make<{ usageBoundedDay?: boolean } | null>(null);
  initialConfigValueAtom.mockReturnValue(liveConfig);
  usageSummary.mockReturnValue(Atom.make(AsyncResult.initial()));
  const bounded = usageByWindowAtom(
    JSON.stringify({
      sinceDay: UsageDay.make("2026-09-01"),
      untilDay: UsageDay.make("2026-09-04"),
      timeZone: "UTC",
      resolution: "boundedDay",
      sinceTime: "2026-09-01T13:00:00Z",
      untilTime: "2026-09-04T06:00:00Z",
    } satisfies UsageSummaryInput),
  );
  const registry = AtomRegistry.make();
  try {
    registry.mount(bounded);
    expect(registry.get(bounded)[0]).toMatchObject({ isPending: true, error: null });
    registry.set(liveConfig, {});
    const [status] = registry.get(bounded);
    expect(status).toMatchObject({
      isPending: false,
      requiresUsageWindowUpdate: true,
      error: "Update this environment to report custom windows longer than 24 hours.",
      summary: null,
    });
    expect(showsUsageErrorsOnly([status!])).toBe(true);
  } finally {
    registry.dispose();
  }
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
