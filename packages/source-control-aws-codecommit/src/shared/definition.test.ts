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

it("round-trips GovCloud console links and rejects mismatched partitions", () => {
  const host = "git-codecommit.us-gov-west-1.amazonaws.com";
  const repository = "MyRepo";
  const url = new URL(definition.changeRequestUrl({ host, repository, number: 7 })!);
  expect(url.host).toBe("us-gov-west-1.console.amazonaws-us-gov.com");
  expect(definition.parseChangeRequestUrl(url)).toMatchObject({ host, repository });
  expect(definition.repositoryUrlFromPage?.(url)).toBe("https://" + host + "/v1/repos/MyRepo");
  const commit = new URL(definition.commitUrl!({ host, repository, sha: "a".repeat(40) })!);
  expect(definition.parseCommitUrl?.(commit)).toMatchObject({ host, repository });
  url.hostname = "us-gov-west-1.console.aws.amazon.com";
  expect(definition.parseChangeRequestUrl(url)).toBeNull();
});
it("recognizes global AWS options without crossing shell commands", () => {
  const close = definition.changeRequestCloseCommand!;
  expect(
    close.test(
      "aws --no-cli-auto-prompt --endpoint-url https://example.org --query 'result.id' codecommit merge-pull-request-by-squash",
    ),
  ).toBe(true);
  expect(close.test("aws --profile example; codecommit merge-pull-request-by-squash")).toBe(false);
  expect(
    close.test(
      "aws codecommit update-pull-request-status --pull-request-status OPEN && echo --pull-request-status CLOSED",
    ),
  ).toBe(false);
});
