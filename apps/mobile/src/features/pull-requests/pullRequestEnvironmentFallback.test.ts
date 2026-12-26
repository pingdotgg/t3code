import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { pullRequestFallbackEnvironment } from "./pullRequestEnvironmentFallback";

const project = (environmentId: string, id: string, canonicalKey: string, displayName?: string) =>
  ({
    environmentId,
    id,
    repositoryIdentity: { canonicalKey, displayName },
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

    // An SSH checkout is named by its server's web address, which its remote does not contain.
    const app = (environmentId: string) =>
      project(environmentId, "app", "code.example.com/team/app", "gitlab/team/app");
    expect(
      pullRequestFallbackEnvironment(
        {
          environmentId: "laptop",
          projectId: "app",
          repository: "gitlab/team/app",
          host: "code.example.com",
        },
        [
          app("laptop"),
          project("desktop", "mirror", "gitlab.com/gitlab/team/app", "gitlab/team/app"),
          app("server"),
        ],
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
