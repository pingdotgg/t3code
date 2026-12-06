import { describe, expect, it } from "vite-plus/test";

import { run } from "./fork-release-preflight.ts";
import { captureCore, specificationRejection } from "./preflightTesting.ts";

const sha = "a".repeat(40);
const web = {
  T3CODE_WEB_ROUTER_URL: "https://app.fork.example.test",
  T3CODE_WEB_LATEST_DOMAIN: "latest.fork.example.test",
  T3CODE_WEB_NIGHTLY_DOMAIN: "nightly.fork.example.test",
};
const connect = {
  T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("accounts.fork.example.test$")}`,
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_fork",
  T3CODE_RELAY_URL: "https://relay.fork.example.test",
};
// A published Nightly from main is not a draft, so it is the release that may deploy hosted Web.
const nightly = { DISPATCH_CHANNEL: "nightly", PUBLISH_ENABLED: "true" };

// Only the GitHub API is stubbed: main has no releases yet and every commit is on main.
const github = {
  graphql: async () => ({
    repository: { releases: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
  }),
  rest: {
    actions: { getWorkflowRun: async () => ({ data: { created_at: "2026-11-24T23:55:00Z" } }) },
    repos: { compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }) },
  },
};

const plan = (env: Record<string, string>, core = captureCore(), eventName = "workflow_dispatch") =>
  run({
    github,
    context: {
      eventName,
      ref: "refs/heads/main",
      repo: { owner: "YmSaki", repo: "t3codeJP" },
      payload: { repository: { default_branch: "main" } },
      sha,
      runId: 100,
      runNumber: 23,
    },
    core,
    env,
  });

describe("fork release preflight", () => {
  it("plans a Nightly that deploys hosted Web with Connect", async () => {
    const core = captureCore();
    await plan({ ...nightly, WEB_PUBLISH_ENABLED: "true", ...web, ...connect }, core);
    expect(core.outputs).toEqual({
      should_build: true,
      release_channel: "nightly",
      ref: sha,
      version: "1.0.0-nightly.20261124.23",
      tag: "v1.0.0-nightly.20261124.23",
      release_name: `T3CodeJP Nightly 1.0.0-nightly.20261124.23 (${sha.slice(0, 12)})`,
      draft: false,
      is_prerelease: true,
      make_latest: false,
      has_update_feed: true,
      publish: true,
      require_signing: true,
      distribution: "all",
      desktop_matrix: expect.stringContaining('"label":"macOS arm64"'),
      cli_matrix: JSON.stringify({ include: [] }),
      has_cli_jobs: false,
      manifest_platforms: "all",
      deploy_web: true,
    });
  });

  it.each([
    ["the dispatch input", { DISTRIBUTION: "windows", DEFAULT_DISTRIBUTION: "cli" }],
    ["the repository default", { DISTRIBUTION: "", DEFAULT_DISTRIBUTION: "windows" }],
  ])("plans a Windows-only desktop release from %s", async (_, env) => {
    const core = captureCore();
    await plan({ ...nightly, ...env, CLI_PUBLISH_ENABLED: "" }, core);
    const targets = (name: string) =>
      (
        JSON.parse(String(core.outputs[name])) as {
          include: Array<{ platform: string; arch: string }>;
        }
      ).include.map(({ platform, arch }) => `${platform}-${arch}`);
    expect(core.outputs).toMatchObject({
      distribution: "windows",
      publish: true,
      has_update_feed: true,
      require_signing: true,
      has_cli_jobs: true,
      manifest_platforms: "win",
    });
    expect(targets("desktop_matrix")).toEqual(["win-x64", "win-arm64"]);
    expect(targets("cli_matrix")).toEqual(["linux-x64", "linux-arm64"]);
  });

  it("rejects hosted Web deployment from a Windows-only release", async () => {
    const windows = { ...nightly, DISTRIBUTION: "windows", ...web, ...connect };
    const core = captureCore();
    expect(
      await specificationRejection(plan({ ...windows, WEB_PUBLISH_ENABLED: "true" }, core)),
    ).toBe(
      "Hosted Web deployment requires distribution=all because it validates all platform CLI archives.",
    );
    expect(core.outputs).toEqual({});
    for (const WEB_PUBLISH_ENABLED of ["", "false"]) {
      const allowed = captureCore();
      await plan({ ...windows, WEB_PUBLISH_ENABLED }, allowed);
      expect(allowed.outputs).toMatchObject({ distribution: "windows", deploy_web: false });
    }
  });

  it("rejects an unknown repository default distribution", async () => {
    const core = captureCore();
    expect(
      await specificationRejection(plan({ ...nightly, DEFAULT_DISTRIBUTION: "macos" }, core)),
    ).toBe("Invalid release distribution.");
    expect(core.outputs).toEqual({});
  });

  it.each([
    ["publishing is off", { ...nightly, PUBLISH_ENABLED: "" }],
    ["hosted Web publishing is off", nightly],
    ["the release is a draft Preview", { PUBLISH_ENABLED: "true", WEB_PUBLISH_ENABLED: "true" }],
  ])("enables Connect without hosted Web when %s", async (_, env) => {
    const core = captureCore();
    await plan({ ...env, ...connect }, core);
    expect(core.outputs).toMatchObject({ should_build: true, deploy_web: false });
  });

  it("publishes an unsigned Nightly with its update feed only when explicitly opted in", async () => {
    const core = captureCore();
    await plan({ ...nightly, T3CODEJP_RELEASE_SIGNING_MODE: "unsigned" }, core);
    expect(core.outputs).toMatchObject({
      publish: true,
      draft: false,
      has_update_feed: true,
      require_signing: false,
    });
  });

  it("requires hosted Web only for a release that deploys it", async () => {
    const core = captureCore();
    expect(
      await specificationRejection(
        plan({ ...nightly, WEB_PUBLISH_ENABLED: "true", ...connect }, core),
      ),
    ).toBe("Set the three fork hosted Web repository variables before publishing hosted Web.");
    expect(core.outputs).toEqual({});
  });

  it.each([
    [{ T3CODE_RELAY_URL: "https://relay.t3.codes" }, "T3CODE_RELAY_URL must be a fork-owned"],
    [
      { T3CODE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("clerk.t3.codes$")}` },
      "T3CODE_CLERK_PUBLISHABLE_KEY must be from the fork-owned Clerk instance.",
    ],
    [
      { T3CODE_CLERK_PASSKEY_RP_DOMAINS: "accounts.fork.example.test,passkeys.t3.codes" },
      "T3CODE_CLERK_PASSKEY_RP_DOMAINS must use fork-owned domains.",
    ],
    [
      { ...web, T3CODE_WEB_NIGHTLY_DOMAIN: "nightly.t3.codes" },
      "T3CODE_WEB_NIGHTLY_DOMAIN must be a fork-owned",
    ],
    [
      { T3CODE_WEB_LATEST_DOMAIN: web.T3CODE_WEB_LATEST_DOMAIN },
      "Set all three hosted Web settings",
    ],
    [{ T3CODE_RELAY_URL: "" }, "Set all four Connect settings"],
    [
      { T3CODE_MOBILE_UPDATES_ENABLED: "invalid" },
      "T3CODE_MOBILE_UPDATES_ENABLED must be unset, 0, or 1.",
    ],
    [
      { T3CODEJP_RELEASE_SIGNING_MODE: "off" },
      "T3CODEJP_RELEASE_SIGNING_MODE must be required or unsigned.",
    ],
  ])("rejects %j before planning outputs", async (overrides, message) => {
    const core = captureCore();
    expect(
      await specificationRejection(plan({ ...nightly, ...connect, ...overrides }, core)),
    ).toContain(message);
    expect(core.outputs).toEqual({});
  });

  it("reports a skipped release without validating build settings", async () => {
    const core = captureCore();
    await plan(
      { PAUSE_NIGHTLY: "true", T3CODE_RELAY_URL: "https://relay.t3.codes" },
      core,
      "schedule",
    );
    expect(core.outputs).toEqual({ should_build: false, release_channel: "nightly" });
    expect(core.notices).toEqual(["Scheduled Nightly is paused."]);
  });
});
