import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pullRequestFallbackEnvironment } from "./pullRequestEnvironmentFallback";

// Without provider metadata, which the wire schema leaves optional.
const project = (environmentId: string, id: string, canonicalKey: string, identity = {}) =>
  ({
    environmentId,
    id,
    repositoryIdentity: { canonicalKey, ...identity },
  }) as unknown as EnvironmentProject;

const projects = [
  project("laptop", "t3", "github.com/pingdotgg/t3code"),
  project("desktop", "other", "github.com/pingdotgg/other"),
  project("server", "t3-copy", "github.com/pingdotgg/t3code"),
];
const target = {
  environmentId: "laptop",
  projectId: "t3",
  repository: "pingdotgg/t3code",
  host: "github.com",
};
const environment = (
  environmentId: string,
  connectionState: EnvironmentConnectionPhase = "connected",
  isEnabled = true,
) => ({ environmentId: EnvironmentId.make(environmentId), connectionState, isEnabled });

describe("pullRequestFallbackEnvironment", () => {
  it("moves to a connected copy of the repository when the original is down", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("desktop"),
        environment("server"),
      ]),
    ).toEqual({ environmentId: "server", projectId: "t3-copy" });
  });

  // The remote of another project below /gitlab can read like the web name of `team/app`, and a
  // list saved before SSH checkouts had web names calls it `team/app`.
  it.each(["gitlab/team/app", "team/app"])("finds an SSH copy below a path by %s", (repository) => {
    const app = (environmentId: string, id = "app", remote = "team/app") =>
      project(environmentId, id, `code.example.com/${remote}`, {
        displayName: `gitlab/${remote}`,
        serverPath: "gitlab",
        provider: "gitlab",
        locator: { remoteUrl: `git@code.example.com:${remote}.git` },
      });
    expect(
      pullRequestFallbackEnvironment(
        { environmentId: "laptop", projectId: "app", repository, host: "code.example.com" },
        [app("laptop"), app("desktop", "other", "gitlab/team/app"), app("server")],
        [environment("desktop"), environment("server")],
      ),
    ).toEqual({ environmentId: "server", projectId: "app" });
  });

  it("stays put while the original is connected or nothing else holds the repository", () => {
    expect(
      pullRequestFallbackEnvironment(target, projects, [
        environment("laptop"),
        environment("server"),
      ]),
    ).toBe(null);
    expect(pullRequestFallbackEnvironment(target, projects, [environment("desktop")])).toBe(null);
  });
});
