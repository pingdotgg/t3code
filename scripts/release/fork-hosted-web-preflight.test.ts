import { describe, expect, it } from "vite-plus/test";

import { run } from "./fork-hosted-web-preflight.ts";
import { captureCore, specificationRejection } from "./preflightTesting.ts";

const sha = "f".repeat(40);
const context = {
  repo: { owner: "YmSaki", repo: "t3codeJP" },
  payload: { repository: { default_branch: "main" } },
};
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

// Only the GitHub API is stubbed: a published Stable release whose CLI assets are uploaded.
function github(tag: string) {
  const version = tag.slice(1);
  const assets = [
    ...["darwin-arm64.tar.gz", "linux-x64.tar.gz", "linux-arm64.tar.gz"].map(
      (platform) => `t3-${version}-${platform}`,
    ),
    ...["win32-x64.zip", "win32-arm64.zip"].map((platform) => `t3-${version}-${platform}`),
    "SHA256SUMS",
    "t3code-release.json",
    "install.sh",
    "install.ps1",
  ].map((name) => ({ name, state: "uploaded", size: 10 }));
  return {
    rest: {
      repos: {
        getReleaseByTag: async () => ({
          data: {
            tag_name: tag,
            draft: false,
            prerelease: false,
            published_at: "2026-11-27T00:00:00Z",
            assets,
          },
        }),
        getCommit: async () => ({ data: { sha } }),
        compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }),
      },
    },
  };
}

const deploy = (env: Record<string, string>, core = captureCore()) =>
  run({
    github: github("v1.2.3"),
    context,
    core,
    env: { RELEASE_TAG: "v1.2.3", EXPECTED_RELEASE_SHA: sha, ...env },
  });

describe("fork hosted Web preflight", () => {
  it("plans the deployment of a published release with or without Connect", async () => {
    for (const env of [web, { ...web, ...connect }]) {
      const core = captureCore();
      await deploy(env, core);
      expect(core.outputs).toEqual({
        sha,
        version: "1.2.3",
        channel: "latest",
        routerUrl: "https://app.fork.example.test",
        latestDomain: "latest.fork.example.test",
        nightlyDomain: "nightly.fork.example.test",
      });
      expect(core.notices).toEqual([`Deploying v1.2.3 from ${sha} to the latest channel.`]);
    }
  });

  it.each([
    [connect, "Set the three fork hosted Web repository variables."],
    [{ T3CODE_WEB_ROUTER_URL: web.T3CODE_WEB_ROUTER_URL }, "Set all three hosted Web settings"],
    [
      { ...web, T3CODE_WEB_ROUTER_URL: "https://app.t3.codes" },
      "T3CODE_WEB_ROUTER_URL must be a fork-owned HTTPS domain origin.",
    ],
    [
      { ...web, ...connect, T3CODE_RELAY_URL: "https://relay.t3.codes" },
      "T3CODE_RELAY_URL must be a fork-owned HTTPS domain origin.",
    ],
    [
      { ...web, ...connect, T3CODE_CLERK_PUBLISHABLE_KEY: "pk_live_invalid" },
      "T3CODE_CLERK_PUBLISHABLE_KEY must be from the fork-owned Clerk instance.",
    ],
    [{ ...web, T3CODE_CLERK_JWT_TEMPLATE: "t3-relay" }, "Set all four Connect settings"],
    [{ ...web, T3CODE_DISTRIBUTION: "upstream" }, "T3CODE_DISTRIBUTION must be unset or fork"],
  ])("rejects %j", async (env, message) => {
    const core = captureCore();
    expect(await specificationRejection(deploy(env, core))).toContain(message);
    expect(core.outputs).toEqual({});
  });
});
