import { assert, describe, it } from "@effect/vitest";

import type { DeploymentRow } from "./deployments.graphql.ts";
import { toDeploymentState, toTrackerDeployment } from "./gitHubDeployments.ts";

describe("toDeploymentState", () => {
  it("collapses GitHub's states into the neutral vocabulary", () => {
    assert.strictEqual(toDeploymentState("PENDING"), "pending");
    assert.strictEqual(toDeploymentState("QUEUED"), "pending");
    assert.strictEqual(toDeploymentState("WAITING"), "pending");
    assert.strictEqual(toDeploymentState("IN_PROGRESS"), "in_progress");
    assert.strictEqual(toDeploymentState("SUCCESS"), "success");
    assert.strictEqual(toDeploymentState("ACTIVE"), "success");
    assert.strictEqual(toDeploymentState("FAILURE"), "failure");
    assert.strictEqual(toDeploymentState("ERROR"), "failure");
    assert.strictEqual(toDeploymentState("INACTIVE"), "inactive");
    assert.strictEqual(toDeploymentState("ABANDONED"), "inactive");
    assert.strictEqual(toDeploymentState("DESTROYED"), "inactive");
  });

  it("reads an unknown or missing state as pending, never failing the row", () => {
    assert.strictEqual(toDeploymentState("SOMETHING_NEW"), "pending");
    assert.strictEqual(toDeploymentState(null), "pending");
    assert.strictEqual(toDeploymentState(undefined), "pending");
  });
});

describe("toTrackerDeployment", () => {
  const row = (overrides: Partial<DeploymentRow>): DeploymentRow =>
    ({
      id: "D_kwDOABCD1234",
      environment: "production",
      originalEnvironment: "production",
      state: "ACTIVE",
      description: "Ship it",
      commitOid: "0123456789abcdef0123456789abcdef01234567",
      ref: { name: "main" },
      createdAt: "2026-11-30T10:00:00.000Z",
      creator: {
        __typename: "User",
        login: "octocat",
        avatarUrl: "https://avatars.githubusercontent.com/u/1",
        name: "Octo Cat",
      },
      latestStatus: {
        state: "SUCCESS",
        description: "Deployed",
        environmentUrl: "https://example.com",
        logUrl: "https://github.com/acme/web/runs/1",
        createdAt: "2026-11-30T10:05:00.000Z",
      },
      ...overrides,
    }) as DeploymentRow;

  const input = { host: "github.com", scope: "acme/web" };

  it("maps a full row with the deployed site as its link", () => {
    assert.deepStrictEqual(toTrackerDeployment(row({}), input), {
      id: "D_kwDOABCD1234",
      environment: "production",
      state: "success",
      ref: "main",
      sha: "0123456789abcdef0123456789abcdef01234567",
      url: "https://example.com",
      description: "Deployed",
      creator: {
        login: "octocat",
        name: "Octo Cat",
        avatarUrl: "https://avatars.githubusercontent.com/u/1",
      },
      createdAt: "2026-11-30T10:00:00.000Z",
      updatedAt: "2026-11-30T10:05:00.000Z",
    });
  });

  it("falls back to the status state, log link, and creation time where each is missing", () => {
    const item = toTrackerDeployment(
      row({ state: null, latestStatus: null, ref: null, description: null }),
      input,
    );
    assert.strictEqual(item?.state, "pending");
    assert.strictEqual(item?.ref, undefined);
    assert.strictEqual(item?.description, undefined);
    assert.strictEqual(item?.url, "https://github.com/acme/web/deployments");
    assert.strictEqual(item?.updatedAt, "2026-11-30T10:00:00.000Z");
  });

  it("drops a row whose commit is unusable rather than inventing one", () => {
    assert.strictEqual(toTrackerDeployment(row({ commitOid: "  " }), input), null);
  });
});
