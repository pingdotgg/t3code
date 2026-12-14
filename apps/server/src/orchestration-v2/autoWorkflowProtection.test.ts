import { describe, expect, it } from "@effect/vitest";
import { NodeId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderWorkflowRounds } from "@t3tools/contracts/providerWorkflow";
import {
  autoWorkflowPressure,
  prospectiveProviderExchange,
  type QuotaWorkflow,
  type WorkflowChargeRoute,
} from "./autoWorkflowProtection.ts";

const project = ProjectId.make("project");
const owner = NodeId.make("declaration");
function route(driver: string, remaining: number, account = driver): WorkflowChargeRoute {
  return {
    projectId: project,
    driver: ProviderDriverKind.make(driver),
    selection: { instanceId: ProviderInstanceId.make(account), model: "large" },
    entitlementKey: driver,
    meters: [{ key: "weekly", remainingPercent: remaining, percentPerTurn: 5 }],
  };
}
const makeWorkflow = (rounds: ProviderWorkflowRounds): QuotaWorkflow => ({
  projectId: project,
  declarationTaskId: owner,
  assignments: new Map(),
  rounds,
});

describe("workflow allowance", () => {
  it("preserves two rounds for the named drivers while a third can take ordinary work", () => {
    const a = route("alpha", 10);
    const b = route("beta", 10);
    const c = route("gamma", 50);
    const routes = [a, b, c];
    const seats = (round: string) => ({
      id: round,
      minimumDistinctDrivers: 2,
      participants: [
        { id: round + "-a", targets: [{ driverKind: a.driver }] },
        { id: round + "-b", targets: [{ driverKind: b.driver }] },
      ] as const,
    });
    const workflow = makeWorkflow([seats("research"), seats("review")]);
    const otherForecast = makeWorkflow([
      { id: "extra", participants: [{ id: "only", targets: [{ driverKind: c.driver }] }] },
    ]);
    const pressure = autoWorkflowPressure(routes, routes, [workflow], otherForecast);
    expect(pressure.get(a)?.acceptedContributionsLost).toBeGreaterThan(0);
    expect(pressure.get(b)?.protectedTurns?.get("weekly")).toBe(2);
    expect(pressure.get(c)).toMatchObject({
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 0,
    });
    expect(pressure.get(c)?.protectedTurns?.get("weekly")).toBe(0);
    const own = autoWorkflowPressure(routes, routes, [workflow], undefined, {
      declarationTaskId: owner,
      participant: "research-a",
    });
    expect(own.get(a)?.acceptedContributionsLost).toBe(0);
    const started: QuotaWorkflow = {
      ...workflow,
      assignments: new Map([
        ["research-a", a.driver],
        ["research-b", b.driver],
      ]),
    };
    expect(
      autoWorkflowPressure(routes, routes, [started]).get(a)?.protectedTurns?.get("weekly"),
    ).toBe(1);
    const externalSpend = route("alpha", 5);
    const changed = autoWorkflowPressure([externalSpend, b, c], [externalSpend, b, c], [started]);
    expect(changed.get(externalSpend)?.acceptedContributionsLost).toBeGreaterThan(0);
  });

  it("counts measured shared pools once and honors model options and independent reviewers", () => {
    const a = route("alpha", 5);
    const alias = {
      ...route("alpha", 5, "alias"),
      selection: {
        ...a.selection,
        instanceId: ProviderInstanceId.make("alias"),
        options: [{ id: "depth", value: "high" }],
      },
    };
    const b = route("beta", 5);
    const routes = [a, alias, b];
    const workflow = makeWorkflow([
      {
        id: "first",
        participants: [{ id: "author", targets: [{ options: [{ id: "depth", value: "high" }] }] }],
      },
      {
        id: "second",
        participants: [
          { id: "critic", role: "review", targets: [{ differentDriverFrom: ["author"] }] },
        ],
      },
    ]);
    const losses = autoWorkflowPressure(routes, routes, [workflow]);
    expect(losses.get(a)?.acceptedContributionsLost).toBe(2);
    expect(losses.get(alias)?.protectedTurns?.get("weekly")).toBe(1);
    expect(losses.get(b)?.acceptedContributionsLost).toBe(1);
    const optional = makeWorkflow([
      {
        id: "single",
        participants: [{ id: "bonus", maySkip: true, targets: [{ driverKind: b.driver }] }],
      },
    ]);
    expect(autoWorkflowPressure(routes, routes, [optional]).get(b)).toMatchObject({
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 1,
    });
    const sameAllowed = makeWorkflow([
      {
        id: "one",
        participants: [
          { id: "a" },
          { id: "b", targets: [{ differentDriverFrom: ["a"] }, { anyCompatible: true }] },
        ],
      },
    ]);
    const sole = route("alpha", 10);
    expect(
      autoWorkflowPressure([sole], [sole], [sameAllowed]).get(sole)?.acceptedContributionsLost,
    ).toBe(1);
  });

  it("uses at most one prospective workflow and never promises an unknown pool", () => {
    const a = route("alpha", 5),
      b = route("beta", 50);
    const routes = [a, b];
    const forecast = prospectiveProviderExchange(project, routes);
    expect(forecast?.rounds[0].participants).toHaveLength(2);
    const pressure = autoWorkflowPressure(routes, routes, [], forecast);
    expect(pressure.get(a)).toMatchObject({
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 1,
    });
    expect(pressure.get(b)?.prospectiveContributionsLost).toBe(0);
    expect(prospectiveProviderExchange(project, [a])).toBeUndefined();
    const unmeasured = { ...a, meters: null };
    const ambiguous = autoWorkflowPressure([unmeasured, b], [a, b], [], forecast);
    expect(ambiguous.get(b)?.protectedTurns?.get("weekly")).toBe(1);
    expect(ambiguous.get(unmeasured)?.protectedTurns).toBeNull();
    expect(ambiguous.get(unmeasured)?.prospectiveContributionsLost).toBeNull();
    const spare = { ...unmeasured, selection: { ...a.selection, model: "new" } };
    const review = makeWorkflow([
      { id: "review", participants: [{ id: "critic", targets: [{ driverKind: b.driver }] }] },
    ]);
    const last = route("beta", 5);
    const choices = [a, spare, last];
    const disjoint = autoWorkflowPressure(choices, choices, [review]);
    expect(disjoint.get(a)?.protectedTurns?.get("weekly")).toBe(0);
    expect(disjoint.get(last)?.protectedTurns?.get("weekly")).toBe(1);
    expect(disjoint.get(last)?.acceptedContributionsLost).toBe(1);
    const parallel = makeWorkflow([
      { id: "ideas", participants: [{ id: "thinker", targets: [{ driverKind: a.driver }] }] },
    ]);
    const independent = autoWorkflowPressure(choices, choices, [parallel, review]);
    expect(independent.get(last)?.acceptedContributionsLost).toBe(1);
    expect(independent.get(last)?.protectedTurns?.get("weekly")).toBe(1);
    expect(independent.get(spare)?.protectedTurns).toBeNull();
    const unseen = makeWorkflow([
      { id: "ideas", participants: [{ id: "thinker", targets: [{ model: "new" }] }] },
    ]);
    const independentFallback = autoWorkflowPressure([last], choices, [unseen, review]);
    expect(independentFallback.get(last)?.acceptedContributionsLost).toBe(1);
    const paid = makeWorkflow([
      { id: "author", participants: [{ id: "author", targets: [{ driverKind: a.driver }] }] },
      { id: "review", participants: [{ id: "critic", targets: [{ driverKind: b.driver }] }] },
    ]);
    const unknownReviewer = { ...b, meters: null };
    const prepaid = autoWorkflowPressure(
      [a, spare],
      [a, spare, unknownReviewer],
      [paid],
      undefined,
      {
        declarationTaskId: owner,
        participant: "author",
      },
    );
    expect(prepaid.get(a)?.protectedTurns?.get("weekly")).toBe(0);
    const fallback = { ...spare, role: "review" as const };
    const flexible = makeWorkflow([
      {
        id: "review",
        participants: [
          {
            id: "critic",
            role: "review",
            targets: [{ driverKind: b.driver }, { driverKind: a.driver, model: "new" }],
          },
        ],
      },
    ]);
    const uncertain = autoWorkflowPressure([last], [last, fallback], [flexible]);
    expect(uncertain.get(last)?.acceptedContributionsLost).toBeNull();
    expect(uncertain.get(last)?.protectedTurns).toBeNull();
    const unrelated = { ...route("delta", 5), projectId: ProjectId.make("other-project") };
    expect(
      autoWorkflowPressure([unrelated], [unrelated], [], forecast).get(unrelated)
        ?.prospectiveContributionsLost,
    ).toBe(0);
  });

  it("seats a participant whose differentDriverFrom names a participant that was skipped", () => {
    const a = route("alpha", 5);
    const workflow = makeWorkflow([
      {
        id: "check",
        participants: [
          {
            id: "scout",
            maySkip: true,
            targets: [{ driverKind: ProviderDriverKind.make("beta") }],
          },
          { id: "critic", targets: [{ driverKind: a.driver, differentDriverFrom: ["scout"] }] },
        ],
      },
    ]);

    const pressure = autoWorkflowPressure([a], [a], [workflow]);

    expect(pressure.get(a)?.acceptedContributionsLost).toBe(1);
  });

  it("keeps a late joiner off the driver of an accepted participant that must stay independent of it", () => {
    const a = route("alpha", 5);
    const workflow: QuotaWorkflow = {
      ...makeWorkflow([
        {
          id: "check",
          participants: [
            { id: "scout", maySkip: true, targets: [{ driverKind: a.driver }] },
            { id: "critic", targets: [{ differentDriverFrom: ["scout"] }] },
          ],
        },
      ]),
      assignments: new Map([["critic", a.driver]]),
      members: new Map([["critic", { driver: a.driver, selection: a.selection }]]),
    };

    const pressure = autoWorkflowPressure([a], [a], [workflow]);

    expect(pressure.get(a)).toMatchObject({
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 0,
    });
    expect(pressure.get(a)?.protectedTurns?.get("weekly")).toBe(0);
  });

  it("keeps a seat off the driver an earlier seat of the same plan took with a target naming it", () => {
    const a = route("alpha", 10);
    const workflow = makeWorkflow([
      {
        id: "check",
        participants: [
          { id: "critic", targets: [{ differentDriverFrom: ["scout"] }] },
          { id: "scout", maySkip: true, targets: [{ driverKind: a.driver }] },
        ],
      },
    ]);

    const pressure = autoWorkflowPressure([a], [a], [workflow]);

    expect(pressure.get(a)).toMatchObject({
      acceptedContributionsLost: 0,
      prospectiveContributionsLost: 0,
    });
    expect(pressure.get(a)?.protectedTurns?.get("weekly")).toBe(1);
  });
});
