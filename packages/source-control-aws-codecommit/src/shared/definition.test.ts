import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";
import { definition } from "./definition.ts";

describe("AWS CodeCommit remotes", () => {
  const recognize = (url: string) => recognizeRemoteWith(definition, url);
  it("recognizes HTTPS and SSH regional remotes", () => {
    for (const [remote, expected] of [
      ["https://git-codecommit.us-east-1.amazonaws.com/v1/repos/t3code-aws-test", true],
      ["git@git-codecommit.us-east-1.amazonaws.com:v1/repos/t3code-aws-test", true],
    ] as const) {
      expect(recognize(remote), `${remote} expected ${expected}`).toEqual({
        kind: "aws-codecommit",
        name: "AWS CodeCommit",
        baseUrl: "https://git-codecommit.us-east-1.amazonaws.com",
      });
    }
  });
  it("rejects unrelated remotes", () => {
    expect(recognize("https://github.com/pingdotgg/t3code.git")).toBeNull();
    expect(recognize("https://git-codecommit.us-east-1.amazonaws.com/v1/repos/a/b")).toBeNull();
  });
});

describe("AWS CodeCommit links", () => {
  it("parses regional console pull requests", () => {
    expect(
      definition.parseChangeRequestUrl(
        new URL(
          "https://us-east-1.console.aws.amazon.com/codesuite/codecommit/repositories/t3code-aws-test/pull-requests/1/details?region=us-east-1",
        ),
      ),
    ).toEqual({
      host: "git-codecommit.us-east-1.amazonaws.com",
      repository: "t3code-aws-test",
      number: 1,
      repositoryUrl:
        "https://us-east-1.console.aws.amazon.com/codesuite/codecommit/repositories/t3code-aws-test?region=us-east-1",
    });
  });
  it("keeps repositories distinct by region", () => {
    const registry = makeSourceControlDefinitionRegistry([definition]);
    expect(
      registry.repositoryKeyFromRemote(
        "git@git-codecommit.us-east-1.amazonaws.com:v1/repos/t3code-aws-test",
      ),
    ).toBe("git-codecommit.us-east-1.amazonaws.com/v1/repos/t3code-aws-test");
    expect(
      registry.repositoryKeyFromRemote(
        "https://git-codecommit.eu-west-1.amazonaws.com/v1/repos/t3code-aws-test",
      ),
    ).toContain("eu-west-1");
  });
});
